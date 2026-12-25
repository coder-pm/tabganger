import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Acting } from '../helpers/acting.ts'
import { startActing } from '../helpers/acting.ts'
import { bodies, brief, click, page, press, run } from '../helpers/presses.ts'
import { waitFor } from '../helpers/wait.ts'

const EDITOR = '<iframe id="frame" srcdoc="<body contenteditable></body>"></iframe>'
const INPUT = '<iframe id="frame" srcdoc="<input id=key aria-label=Key>"></iframe>'
/** The text of the frame is kept when the frame goes. */
const tabs = (frame: string): string =>
  page(`<div role="tablist"><button id="preview" role="tab">Preview</button></div><div id="box">${frame}</div><button id="post">Post</button><button id="next">Next</button>`, `
    let kept = ''
    by('preview').onclick = () => {
      const { body } = by('frame').contentDocument
      kept = body.querySelector('input')?.value ?? body.innerText
      by('box').innerHTML = '<p>Preview</p>'
    }
    by('post').onclick = () => post(kept)`)

/** The ref of the only text box, once the frame has it. */
const boxOf = (acting: Acting): Promise<string> =>
  waitFor('the text box', async () => (await acting.content()).elements.find(({ role }) => role === 'textbox')?.ref)

test('a text in a frame counts after the page removed the frame', async (t) => {
  const acting = await startActing(t)
  const gone = { value: undefined, byAgent: true, gone: true }
  await acting.open(tabs(EDITOR))
  await acting.act([{ type: 'type', ref: await boxOf(acting), text: 'hello' }, click('#preview')])
  const [denied] = await run(acting, [click('#post')], [false], 403)
  assert.deepEqual(denied?.fields.map(brief), [gone])
  assert.deepEqual([denied.fields[0]?.frame, denied.fields[0]?.length], ['about: (not a web address)', 5])
  assert.deepEqual(acting.site.posts, [])
  // The question about another press lists it too. After Allow it is over.
  const [allowed] = await run(acting, [click('#next'), click('#post')], [true])
  assert.deepEqual(allowed?.fields.map(brief), [gone])
  assert.deepEqual(bodies(acting), ['hello'])

  await t.test('also when it was written with single keys', async () => {
    await acting.openNext(tabs(INPUT))
    const [question] = await run(acting, [{ type: 'click', ref: await boxOf(acting) }, press('k'), click('#preview'), click('#post')], [false], 403)
    assert.deepEqual(question?.fields.map(brief), [gone])
  })
  await t.test('also when the frame goes at the last key', async () => {
    await acting.openNext(page(`${INPUT}<button id="post">Post</button>`, `
      const watch = setInterval(() => { const key = by('frame').contentDocument.getElementById('key'); if (!key) return; clearInterval(watch); key.oninput = () => { if (key.value === 'hello') by('frame').remove() } }, 10)`))
    const [question] = await run(acting, [{ type: 'type', ref: await boxOf(acting), text: 'hello' }, click('#post')], [false], 403)
    assert.deepEqual(question?.fields.map(brief), [gone])
  })
  await t.test('and is asked about in a bar after which another text comes', async () => {
    await acting.openNext(tabs(EDITOR).replace(encodeURIComponent('<button id="post">Post</button>'), encodeURIComponent('<div role="toolbar"><button id="post">Post</button></div><textarea>draft</textarea>')))
    const [question] = await run(acting, [{ type: 'type', ref: await boxOf(acting), text: 'hello' }, click('#preview'), click('#post')], [false], 403)
    assert.deepEqual(question?.fields.map(brief), [{ value: 'draft' }, gone])
  })
  await t.test('and a secret one is shown as such', async () => {
    await acting.openNext(tabs(INPUT.replace('<input', '<input type=password')))
    const [question] = await run(acting, [{ type: 'type', ref: await boxOf(acting), text: 'hello' }, click('#preview'), click('#post')], [false], 403)
    assert.deepEqual(question?.fields.map(brief), [{ ...gone, masked: true }])
  })
})

test('a frame that is gone does not count when nothing of the agent was left in it', async (t) => {
  const acting = await startActing(t)
  await t.test('an emptied field', async () => {
    await acting.open(tabs(EDITOR))
    const ref = await boxOf(acting)
    await run(acting, [{ type: 'type', ref, text: 'hello' }, { type: 'type', ref, text: '' }, click('#preview'), click('#post')])
  })
  await t.test('a page that was loaded again', async () => {
    const tab = await acting.openNext(tabs(EDITOR))
    await run(acting, [{ type: 'type', ref: await boxOf(acting), text: 'hello' }, click('#preview')])
    await tab.reload()
    await run(acting, [click('#post')])
  })
  await t.test('a text that was sent with the press that removed the frame', async () => {
    await acting.openNext(page(`${EDITOR}<button id="post">Post</button><button id="next">Next</button>`, `by('post').onclick = () => { post(by('frame').contentDocument.body.innerText); by('frame').remove() }`))
    await run(acting, [{ type: 'type', ref: await boxOf(acting), text: 'hello' }, click('#post'), click('#next')], [true])
  })
})

test('a text that a press took out of its frame without sending it still counts', async (t) => {
  const acting = await startActing(t)
  await acting.open(page(`${EDITOR}<button id="next">Continue</button><button id="post">Publish</button>`, `
    let kept
    by('next').onclick = () => { kept = by('frame').contentDocument.body.innerText; by('frame').remove() }
    by('post').onclick = () => post(kept)`))
  const questions = await run(acting, [{ type: 'type', ref: await boxOf(acting), text: 'hello' }, click('#next'), click('#post')], [true, true])
  assert.deepEqual(questions.map(({ fields }) => fields.map(brief)), [[{ value: 'hello', byAgent: true }], [{ value: undefined, byAgent: true, gone: true }]])
})

test('an allowed press ends the count of a field in another frame that was sent and removed', async (t) => {
  const acting = await startActing(t)
  await acting.open(page(`${INPUT}<button id="post">Post</button><button id="next">Next</button>`, `
    by('post').onclick = () => { const key = by('frame').contentDocument.getElementById('key'); post(key.value); key.remove() }`))
  const [question] = await run(acting, [{ type: 'type', ref: await boxOf(acting), text: 'hello' }, click('#post'), click('#next')], [true])
  assert.deepEqual(question?.fields.map(brief), [{ value: 'hello', byAgent: true }])
})

test('the fields that are not shown are counted in all frames', async (t) => {
  const acting = await startActing(t)
  const tab = await acting.open(page(`<iframe id="frame" srcdoc="<p>Many</p>"></iframe><button id="post">Post</button>`))
  await tab.frameLocator('iframe').locator('p').evaluate(`document.body.innerHTML = '<textarea>a</textarea>'.repeat(620)`)
  const [question] = await run(acting, [click('#post')], [false], 403)
  assert.deepEqual([question?.fields.length, question?.moreFields], [500, 120])
})

test('a bar in a frame asks while a text is on the page around it', async (t) => {
  const acting = await startActing(t)
  const frame = `<iframe srcdoc="<div role='toolbar'><button>Bold</button></div><input id=key aria-label=Key>"></iframe>`
  for (const [what, html, asks] of [
    ['a text in the frame alone', frame, false],
    ['a text on the page too', `<textarea>draft</textarea>${frame}`, true],
  ] as const) {
    await t.test(what, async () => {
      const tab = await acting.openNext(page(html))
      await tab.frameLocator('iframe').locator('#key').focus()
      const bold = { type: 'click', ref: await acting.ref('button', 'Bold') }
      await run(acting, [press('k'), bold], asks ? [false] : [], asks ? 403 : 200)
    })
  }
})

test('the address of the page around a frame is compared right before the press', async (t) => {
  const acting = await startActing(t)
  const frame = `<textarea>draft</textarea><button onpointerenter="parent.history.pushState(null, '', '?other')" onclick="parent.document.body.dataset.count = 1">Inner</button>`
  const tab = await acting.open(page(`<iframe srcdoc="${frame.replaceAll('"', '&quot;')}"></iframe>`))
  await run(acting, [{ type: 'click', ref: await acting.ref('button', 'Inner') }], [true], 409)
  assert.equal(await tab.getAttribute('body', 'data-count'), null)
})

test('a form that is held shows a text of another frame beside it', async (t) => {
  const acting = await startActing(t)
  await acting.open(page(`<form method="post" action="/posted"><input type="hidden" name="message"></form>${EDITOR}<button id="post" aria-haspopup="menu">Post</button>`, `
    const [form] = document.forms
    form.onsubmit = () => { form.elements.message.value = by('frame').contentDocument.body.innerText }
    by('post').onclick = () => form.requestSubmit()`))
  const [question] = await run(acting, [{ type: 'type', ref: await boxOf(acting), text: 'hello' }, click('#post')], [true])
  assert.deepEqual(question?.fields.map(brief), [{ value: '' }, { value: 'hello', byAgent: true }])
  assert.deepEqual(bodies(acting), ['message=hello'])
})

/** Runs the script once the frame has its field, which is `key` in there. */
const withKey = (script: string): string =>
  page(`${INPUT}<button id="post">Post</button><button id="next">Next</button>`, `
    const watch = setInterval(() => { const key = by('frame').contentDocument.getElementById('key'); if (!key) return; clearInterval(watch); ${script} }, 10)`)

test('a text in a frame counts when the page takes it at a key', async (t) => {
  const acting = await startActing(t)
  for (const [key, name] of [['Space', ' '], ['Tab', 'Tab'], ['Escape', 'Escape'], ['ArrowUp', 'ArrowUp'], ['Backspace', 'Backspace']] as const) {
    await t.test(key, async () => {
      await acting.openNext(withKey(`key.onkeydown = (event) => { if (event.key === '${name}') key.value = '' }`))
      const [question] = await run(acting, [{ type: 'type', ref: await boxOf(acting), text: 'hello' }, press(key), click('#post')], [false], 403)
      assert.deepEqual(question?.fields.map(({ value, byAgent, taken }) => [value?.trim() || undefined, byAgent, taken]), [[undefined, true, true]])
    })
  }
  await t.test('and when the frame goes at its first key', async () => {
    await acting.openNext(withKey(`key.oninput = () => by('frame').remove()`))
    const [question] = await run(acting, [{ type: 'click', ref: await boxOf(acting) }, press('y'), click('#post')], [false], 403)
    assert.deepEqual(question?.fields.map(brief), [{ value: undefined, byAgent: true, gone: true }])
  })
})

test('a frame that goes after an allowed Enter does not ask again', async (t) => {
  const acting = await startActing(t)
  await acting.open(withKey(`key.onkeydown = async (event) => { if (event.key !== 'Enter') return; await post(key.value); setTimeout(() => by('frame').remove(), 200) }`))
  const [question] = await run(acting, [{ type: 'type', ref: await boxOf(acting), text: 'hello' }, press('Enter'), { type: 'wait', ms: 400 }, click('#next')], [true])
  assert.deepEqual(question?.fields.map(brief), [{ value: 'hello', byAgent: true }])
})
