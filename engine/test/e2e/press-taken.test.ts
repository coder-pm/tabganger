import assert from 'node:assert/strict'
import { test } from 'node:test'
import { startActing } from '../helpers/acting.ts'
import { bodies, brief, click, page, press, run, type } from '../helpers/presses.ts'

const POST = '<button id="post">Post</button><button id="next">Next</button>'
/** Its script takes each key out of the field and keeps it. */
const EACH_KEY = page(`<textarea id="keys"></textarea>${POST}`, `
  let kept = ''
  by('keys').oninput = () => { kept += by('keys').value; by('keys').value = '' }
  by('post').onclick = () => { post(kept); kept = '' }`)
/** Its script takes the text after each space. */
const EACH_WORD = page(`<textarea id="keys"></textarea>${POST}`, `
  let kept = ''
  by('keys').oninput = () => { if (by('keys').value.endsWith(' ')) { kept += by('keys').value; by('keys').value = '' } }
  by('post').onclick = () => { post(kept + by('keys').value); kept = by('keys').value = '' }`)

test('a text that the page took still counts after the engine typed nothing into its field', async (t) => {
  const acting = await startActing(t)
  for (const [what, text, sent] of [
    ['an empty text', '', 'hello'],
    ['a space', ' ', 'hello '],
  ] as const) {
    await t.test(what, async () => {
      const posts = acting.site.posts.length
      await acting.openNext(EACH_KEY)
      const questions = await run(acting, [type('#keys', 'hello'), type('#keys', text), click('#post'), type('#keys', text), click('#next')], [true])
      assert.deepEqual(questions[0]?.fields.map(brief), [{ value: undefined, byAgent: true, taken: true }])
      assert.deepEqual(bodies(acting).slice(posts), [sent])
    })
  }
})

test('a field that holds a text again is shown with that text alone', async (t) => {
  const acting = await startActing(t)
  await acting.open(page(`<input id="keys">${POST}`, `by('keys').oninput = () => { if (by('keys').value.startsWith('/')) by('keys').value = '' }`))
  const [question] = await run(acting, [type('#keys', '/'), type('#keys', 'hello'), click('#post')], [false], 403)
  assert.deepEqual(question?.fields.map(brief), [{ value: 'hello', byAgent: true }])
})

test('a text that is written key by key counts when the page takes each key', async (t) => {
  const acting = await startActing(t)
  await acting.open(EACH_KEY)
  const [question] = await run(acting, [click('#keys'), press('o'), press('k'), click('#post'), click('#next')], [true])
  assert.deepEqual(question?.fields.map(brief), [{ value: undefined, byAgent: true, taken: true }])
  assert.deepEqual(bodies(acting), ['ok'])
  // A key that writes nothing leaves nothing behind.
  await acting.openNext(EACH_KEY)
  await run(acting, [click('#keys'), press('Backspace'), press('Space'), press('Tab'), click('#keys'), press('ArrowLeft'), click('#post')])
})

test('the question says when the page took a part of the text', async (t) => {
  const acting = await startActing(t)
  const left = { value: 'nice', byAgent: true, taken: true }
  await acting.open(EACH_WORD)
  const [question] = await run(acting, [type('#keys', 'some words then nice'), click('#post'), click('#next')], [true])
  assert.deepEqual(question?.fields.map(brief), [left])
  assert.deepEqual(bodies(acting), ['some words then nice'])
  for (const [what, more, value] of [
    ['a key', press('End'), 'nice'],
    ['a text at the end', { ...type('#keys', 'ly'), clear: false }, 'nicely'],
    ['an empty text', type('#keys', ''), undefined],
  ] as const) {
    await t.test(`also after ${what}`, async () => {
      await acting.openNext(EACH_WORD)
      const [question] = await run(acting, [type('#keys', 'some words then nice'), more, click('#post')], [false], 403)
      assert.deepEqual(question?.fields.map(brief), [{ ...left, value }])
    })
  }
})

test('a page that only writes the text in another way has not taken a part of it', async (t) => {
  const acting = await startActing(t)
  await acting.open(page(`<input id="keys">${POST}`, `by('keys').oninput = () => { by('keys').value = by('keys').value.toUpperCase().replaceAll(' ', '') }`))
  const [question] = await run(acting, [type('#keys', 'one two'), click('#post')], [false], 403)
  assert.deepEqual(question?.fields.map(brief), [{ value: 'ONETWO', byAgent: true }])
})

test('a text whose field makes room for another field with a text is not forgotten', async (t) => {
  const acting = await startActing(t)
  for (const [what, other, isShown] of [
    ['a search', '<input id="other" type="search" value="draft">', false],
    ['a title', '<input id="other" value="draft">', true],
  ] as const) {
    await t.test(what, async () => {
      const posts = acting.site.posts.length
      await acting.openNext(page(`${other}<textarea id="keys"></textarea>${POST}`, `
        let kept
        by('keys').oninput = () => { kept = by('keys').value; if (kept === 'hello') { by('keys').remove(); by('other').focus() } }
        by('post').onclick = () => post(kept)`))
      const [question] = await run(acting, [type('#keys', 'hello'), click('#post')], [true])
      assert.deepEqual(question?.fields.map(brief), [...(isShown ? [{ value: 'draft', byAgent: true }] : []), { value: 'hello', byAgent: true, gone: true }])
      assert.deepEqual(bodies(acting).slice(posts), ['hello'])
    })
  }
})

test('a bar asks when a text that is gone may have been before it', async (t) => {
  const acting = await startActing(t)
  await acting.open(page(`<div id="box"><textarea id="keys"></textarea><button id="show" aria-expanded="false">Preview</button></div><div role="toolbar"><button id="post">Post</button></div><textarea>draft</textarea>`, `
    let kept
    by('show').onclick = () => { kept = by('keys').value; by('box').remove() }
    by('post').onclick = () => post(kept)`))
  const [question] = await run(acting, [type('#keys', 'hello'), click('#show'), click('#post')], [false], 403)
  assert.deepEqual(question?.fields.map(brief), [{ value: 'draft' }, { value: 'hello', byAgent: true, gone: true }])
})
