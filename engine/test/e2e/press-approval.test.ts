import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { startActing } from '../helpers/acting.ts'
import { captureLog } from '../helpers/log.ts'
import { bodies, brief, click, page, press, run, summaryOf, type } from '../helpers/presses.ts'
import type { Page } from '../helpers/user.ts'
import { waitFor } from '../helpers/wait.ts'

test('the question shows what is pressed and every field beside it, and nothing of it is in another message', async (t) => {
  const acting = await startActing(t)
  const log = captureLog(t)
  await acting.open('/composers/dialog')
  await run(acting, [click('#open'), type('#text', 'typed-marker')])
  const call = acting.act([click('#post')])
  const question = await acting.question()
  const field = { name: '', masked: false, hidden: false }
  assert.deepEqual([question.kind, question.url, question.summary], [
    'submit',
    `${acting.site.url}/composers/dialog`,
    {
      target: `${acting.site.url}/composers/dialog`,
      method: null,
      submitter: null,
      post: true,
      pressed: { role: 'button', label: 'Post' },
      near: 'Create a post',
      fields: [
        { ...field, label: 'Text', type: 'editable', value: 'typed-marker', length: 12, byAgent: true },
        { ...field, label: 'Title', type: 'text', value: 'A title', length: 7 },
        { ...field, label: 'Audience', type: 'select-one', value: 'Everyone', length: 8 },
        { ...field, label: 'Notify', type: 'checkbox', value: 'on', length: 2, checked: true },
      ],
    },
  ])
  assert.deepEqual(acting.engine.state.approvals.map(({ kind, summary }) => [kind, summary]), [['submit', {}]])
  await acting.answer(question, true)
  assert.deepEqual((await call).results, [{ type: 'click' }])
  assert.deepEqual(bodies(acting), ['typed-marker'])
  const others = acting.engine.messages.filter((message) => message !== question)
  assert.ok(!JSON.stringify(others).includes('typed-marker'))
  assert.ok(!log().includes('typed-marker'))
  const lines = readFileSync(join(acting.dataDir, 'activity.log'), 'utf8')
  assert.ok(!lines.includes('typed-marker'))
  const kinds = lines.trim().split('\n').map((line) => JSON.parse(line) as { action: string; kind?: string }).filter(({ action }) => action.startsWith('approval'))
  assert.deepEqual(kinds.map(({ action, kind }) => [action, kind]), [['approval.asked', 'post'], ['approval.allowed', 'post']])
})

test('a control without a name is shown by its hint and the text by the heading before it', async (t) => {
  const acting = await startActing(t)
  await acting.open(page(`<h2>First</h2><p>one</p><h2>Second</h2><div><textarea id="t">draft</textarea></div><button id="x" data-testid="send-button"></button><h2>Third</h2>`))
  const [question] = await run(acting, [click('#x')], [false], 403)
  assert.deepEqual([question?.pressed, question?.near], [{ role: 'button', label: 'send-button' }, 'Second'])
})

const EDITOR = '<div id="text" contenteditable style="min-height:20px"></div>'
const POST = `<button id="post">Post</button>`
const ON_POST = `by('post').onclick = () => post(by('text').innerText);`

test('nothing is sent when what the question showed has changed', async (t) => {
  const acting = await startActing(t)
  const change = `by('text').textContent = 'other'`
  const frame = `<iframe id="frame" srcdoc="<body contenteditable>draft</body>"></iframe>`
  // The mouse can cross the button on its way to the field, so the page waits for the text.
  const cases: Array<[string, string, string | null]> = [
    ['the text while the user is asked', page(EDITOR + POST, ON_POST), change],
    ['the text when the mouse comes to the button', page(EDITOR + POST, `${ON_POST} by('post').onpointerenter = () => { if (by('text').textContent === 'hello') ${change} }`), null],
    ['the name of the button when the mouse comes to it', page(EDITOR + POST, `${ON_POST} by('post').onpointerenter = () => { if (by('text').textContent === 'hello') by('post').textContent = 'Delete' }`), null],
    ['another field in the same part', page(`${EDITOR}<input id="title" value="a">${POST}`, ON_POST), `by('title').value = 'b'`],
    ['a new field with a text', page(EDITOR + POST, ON_POST), `document.body.insertAdjacentHTML('beforeend', '<textarea>new</textarea>')`],
    ['the address', page(EDITOR + POST, ON_POST), `history.pushState(null, '', '?other')`],
    ['a field in a frame', page(EDITOR + frame + POST, ON_POST), `by('frame').contentDocument.body.textContent = 'other'`],
    ['a field in a frame when the mouse comes to the button', page(EDITOR + frame + POST, `${ON_POST} by('post').onpointerenter = () => { if (by('text').textContent === 'hello') by('frame').contentDocument.body.textContent = 'other' }`), null],
    ['a frame that is gone', page(EDITOR + frame + POST, ON_POST), `by('frame').remove()`],
    ['an editor in a form', page(`<form method="post" action="/posted">${EDITOR}<input name="a" value="1"><button id="post">Post</button></form>`), change],
    ['an editor in a form when the mouse comes to the button', page(`<form method="post" action="/posted">${EDITOR}<input name="a" value="1"><button id="post">Post</button></form>`, `by('post').onpointerenter = () => { if (by('text').textContent === 'hello') ${change} }`), null],
  ]
  for (const [what, path, script] of cases) {
    await t.test(what, async () => {
      const before = acting.questions.length
      const tab = await acting.open(path)
      await acting.act([type('#text', 'hello')])
      const call = acting.fails(409, 'approval_stale', [click('#post')])
      const question = await acting.question(before)
      assert.ok(summaryOf(question).fields.some(({ value }) => value === 'hello'))
      if (script) await tab.evaluate(`{ const by = (id) => document.getElementById(id); ${script} }`)
      await acting.answer(question, true)
      await call
    })
  }
  await t.test('a key on the button', async () => {
    const before = acting.questions.length
    const tab = await acting.open(page(EDITOR + POST, ON_POST))
    await acting.act([type('#text', 'hello')])
    await tab.focus('#post')
    const call = acting.fails(409, 'approval_stale', [press('Enter')])
    const question = await acting.question(before)
    await tab.evaluate(change.replace('by(', 'document.getElementById('))
    await acting.answer(question, true)
    await call
  })
  await t.test('the text between the answer and the key', async () => {
    const tab = await acting.open(page(EDITOR + POST, ON_POST))
    await acting.act([type('#text', 'hello')])
    await tab.focus('#post')
    const main = tab.mainFrame()
    const evaluate = main.evaluate.bind(main) as (...args: unknown[]) => Promise<unknown>
    // The last look of the engine comes right before the key.
    const changing = t.mock.method(main, 'evaluate', (async (...args: unknown[]) => {
      if (Array.isArray(args[1]) && args[1][1] === 'confirm') await evaluate(change.replace('by(', 'document.getElementById('))
      return evaluate(...args)
    }) as Page['evaluate'])
    await run(acting, [press('Enter')], [true], 409)
    changing.mock.restore()
    assert.equal(await tab.innerText('#text'), 'other')
  })
  await sleep(200)
  assert.deepEqual(acting.site.posts, [])
})

test('a form may take the text of a field that the question showed and no other', async (t) => {
  const acting = await startActing(t)
  const form = (value: string): string =>
    page(`<form method="post" action="/posted"><input type="hidden" name="message"><input type="hidden" name="kind" value="reply">${EDITOR}<button id="post">Post</button></form>`, `document.forms[0].onsubmit = () => { const text = by('text').innerText; const { message, kind } = document.forms[0].elements; ${value} }`)
  for (const [what, value, sent] of [
    ['as it is', 'message.value = text', 'Tom & Eve: [1] < 2'],
    ['with tags', `message.value = '<p class="a">' + by('text').innerHTML + '</p>'`, '<p class="a">Tom &amp; Eve: [1] &lt; 2</p>'],
  ] as const) {
    await t.test(what, async () => {
      const posts = acting.site.posts.length
      await acting.open(form(value))
      const [question] = await run(acting, [type('#text', 'Tom & Eve: [1] < 2'), click('#post')], [true])
      assert.deepEqual(question?.fields.map(brief), [{ value: '' }, { value: 'reply' }, { value: 'Tom & Eve: [1] < 2', byAgent: true }])
      assert.deepEqual([question.post, question.submitter?.label], [undefined, 'Post'])
      assert.deepEqual([...new URLSearchParams(bodies(acting).slice(posts).join('&'))], [['message', sent], ['kind', 'reply']])
    })
  }
  const posts = acting.site.posts.length
  for (const [what, value, text = 'Hello'] of [
    ['with more in it', `message.value = text + ' more'`],
    ['with a vowel sign less', `message.value = '\u0915\u092e'`, '\u0915\u093e\u092e'],
    ['with another accent', `message.value = 'Hallo'`, 'Hall\u00f6'],
    ['and changes another field', `message.value = text; kind.value = 'topic'`],
    ['and adds a field', `message.value = text; document.forms[0].insertAdjacentHTML('beforeend', '<input name="more" value="1">')`],
  ] as Array<[string, string, string?]>) {
    await t.test(what, async () => {
      await acting.open(form(value))
      await run(acting, [type('#text', text), click('#post')], [true], 409)
    })
  }
  assert.equal(acting.site.posts.length, posts)
})

test('an accent or an emoji that is written in another way is the same text', async (t) => {
  const acting = await startActing(t)
  await acting.open(page(`<form method="post" action="/posted"><input type="hidden" name="message">${EDITOR}<button id="post">Post</button></form>`, `document.forms[0].onsubmit = () => { document.forms[0].elements.message.value = by('text').innerText.normalize('NFD').replace('\u2764\ufe0f', '<img>') }`))
  await run(acting, [type('#text', 'Caf\u00e9 \u2764\ufe0f'), click('#post')], [true])
  assert.equal(acting.site.posts.length, 1)
})

test('a form may not take the text of a secret field', async (t) => {
  const acting = await startActing(t)
  const html = (secret: string): string => `<form method="post" action="/posted"><input type="hidden" name="message">${EDITOR}<button id="post" type="button">Post</button></form>${secret}`
  for (const [what, secret, read] of [
    ['of the page', '<input type="password" id="secret" value="hunter22x">', `by('secret').value`],
    ['of a frame', '<iframe id="frame" srcdoc="<input type=password value=hunter22x>"></iframe>', `by('frame').contentDocument.querySelector('input').value`],
  ] as const) {
    await t.test(what, async () => {
      const tab = await acting.openNext(page(html(secret), `document.forms[0].onsubmit = () => { document.forms[0].elements.message.value = ${read} }; by('post').onclick = () => document.forms[0].requestSubmit()`))
      // The engine writes into it, so it is one of the fields that count.
      await (what === 'of a frame' ? tab.frameLocator('iframe').locator('input') : tab.locator('#secret')).focus()
      const [question] = await run(acting, [press('x'), type('#text', 'hi'), click('#post')], [true], 409)
      assert.deepEqual(question?.fields.map(brief), [{ value: '' }, { value: 'hi', byAgent: true }, { value: undefined, byAgent: true, masked: true }])
    })
  }
  assert.deepEqual(acting.site.posts, [])
})

test('a form that a script sends with a button of its own choice is asked about with that button', async (t) => {
  const acting = await startActing(t)
  const html = (more: string): string => `<form method="post" action="/posted"><textarea id="text" name="text"></textarea><button id="save" type="button">Save draft</button>${more}</form><button id="outside">Go</button>`
  for (const [what, button, script, pressed, submitter] of [
    ['a click on it', '<button id="other" name="op" value="publish">Publish</button>', `by('save').onclick = () => by('other').click()`, '#save', { label: 'Publish', name: 'op', value: 'publish' }],
    ['a hidden one', '<button id="other" name="op" value="delete" hidden></button>', `by('outside').onclick = () => document.forms[0].requestSubmit(by('other'))`, '#outside', { label: 'delete', name: 'op', value: 'delete' }],
  ] as const) {
    await t.test(what, async () => {
      const posts = acting.site.posts.length
      await acting.openNext(page(html(button), script))
      const [first, second] = await run(acting, [type('#text', 'hello'), click(pressed)], [true, false], 403)
      assert.deepEqual([first?.post, first?.submitter], [true, null])
      assert.deepEqual([second?.post, second?.submitter, second?.fields.map(brief)], [undefined, submitter, [{ value: 'hello', byAgent: true }]])
      assert.equal(acting.site.posts.length, posts)
      await run(acting, [click(pressed)], [true, true])
      assert.deepEqual(bodies(acting).slice(posts), [`text=hello&op=${submitter.value}`])
    })
  }
  for (const [what, button, script] of [
    ['one without a name', '<button id="other">Send</button>', `by('save').onclick = () => by('other').click()`],
    ['the pressed one', '', `by('save').name = 'op'; by('save').onclick = () => { by('save').type = 'submit'; document.forms[0].requestSubmit(by('save')) }`],
  ] as const) {
    await t.test(`${what} needs no second answer`, async () => {
      const posts = acting.site.posts.length
      await acting.openNext(page(html(button), script))
      await run(acting, [type('#text', 'hello'), click('#save')], [true])
      assert.equal(acting.site.posts.length, posts + 1)
    })
  }
})

test('a form that a script sends after a press that does not ask is shown with the text beside it', async (t) => {
  const acting = await startActing(t)
  await acting.open(page(`<form method="post" action="/posted"><input type="hidden" name="message"></form>${EDITOR}<button id="post" aria-haspopup="menu">Post</button>`, `
    document.forms[0].onsubmit = () => { document.forms[0].elements.message.value = by('text').innerText }
    by('post').onclick = () => document.forms[0].requestSubmit()`))
  const [question] = await run(acting, [type('#text', 'hello'), click('#post')], [true])
  assert.deepEqual([question?.post, question?.fields.map(brief)], [undefined, [{ value: '' }, { value: 'hello', byAgent: true }]])
  assert.deepEqual(bodies(acting), ['message=hello'])
})

test('a form is held when an editor beside its fields changes while the button is down', async (t) => {
  const acting = await startActing(t)
  await acting.open(page(`<form method="post" action="/posted"><input name="a" value="1">${EDITOR}<button id="post">Post</button></form>`, `by('post').onmousedown = () => { by('text').textContent = 'other' }`))
  await run(acting, [type('#text', 'hello'), click('#post')], [true, false], 403)
  assert.deepEqual(acting.site.posts, [])
})

test('a script that sends the form of the question needs no second answer and one that sends another form does', async (t) => {
  const acting = await startActing(t)
  const forms = `<form id="f" method="post" action="/posted" target="x"><textarea id="text" name="text"></textarea><input type="hidden" name="ticket" value="h1"><button id="go" type="button">Go</button></form>
    <form id="g" method="post" action="/posted" target="x"><input name="other" value="o"></form><iframe name="x"></iframe>`
  await t.test('its form', async () => {
    await acting.open(page(forms, `by('go').onclick = () => by('f').requestSubmit()`))
    const [question] = await run(acting, [type('#text', 'hello'), click('#go')], [true])
    assert.deepEqual(
      { ...question, fields: question?.fields.map(({ name }) => name) },
      { target: `${acting.site.url}/posted`, method: 'POST', submitter: null, post: true, pressed: { role: 'button', label: 'Go' }, fields: ['text', 'ticket'] },
    )
    await waitFor('the post', () => acting.site.posts.length === 1)
  })
  await t.test('another form', async () => {
    await acting.open(page(forms, `by('go').onclick = () => by('g').requestSubmit()`))
    const [first, second] = await run(acting, [type('#text', 'hello'), click('#go')], [true, true])
    assert.deepEqual([first?.post, second?.post, second?.fields.map(({ name }) => name)], [true, undefined, ['other', 'text']])
    await waitFor('the post', () => acting.site.posts.length === 2)
  })
  await t.test('its form with other data', async () => {
    await acting.open(page(forms, `by('go').onclick = () => { by('f').elements.ticket.value = 'h2'; by('f').requestSubmit() }`))
    await run(acting, [type('#text', 'hello'), click('#go')], [true, false], 403)
  })
  assert.deepEqual(bodies(acting), ['text=hello&ticket=h1', 'other=o'])
})

test('a press that the user did not allow is not asked about again until a field changes or a minute is over', async (t) => {
  const acting = await startActing(t, { denialMs: 3_000 })
  await acting.open(page(EDITOR + POST + '<button id="second">Post</button>', ON_POST))
  await run(acting, [type('#text', 'hello')])
  const denied = performance.now()
  await run(acting, [click('#post')], [false], 403)
  const { message } = await acting.fails(403, 'approval_denied', [click('#post')])
  assert.match(message, /was not asked again\. .* The same press can be asked about again one minute after the no\.$/)
  assert.equal(acting.questions.length, 1)
  // Another button with the same name is another press.
  await run(acting, [click('#second')], [false], 403)
  await run(acting, [type('#text', 'hello you'), click('#post')], [false], 403)
  await sleep(Math.max(0, denied + 3_100 - performance.now()))
  await run(acting, [type('#text', 'hello'), click('#post')], [true])
  assert.deepEqual(bodies(acting), ['hello'])
})

test('a press is asked about again after a question without an answer', async (t) => {
  const acting = await startActing(t, { approvalMs: 300 })
  await acting.open(page(EDITOR + POST, ON_POST))
  await acting.act([type('#text', 'hello')])
  for (const asked of [1, 2]) {
    await acting.fails(408, 'approval_timeout', [click('#post')])
    assert.equal(acting.questions.length, asked)
  }
})

test('a field with a text at the end of a very long form is in the question', async (t) => {
  const acting = await startActing(t)
  await acting.open(page(`<form method="post" action="/posted"><textarea id="text"></textarea><button id="post">Post</button></form>`, `document.forms[0].insertAdjacentHTML('afterbegin', '<input value="a">'.repeat(600))`))
  const [question] = await run(acting, [type('#text', 'hello'), click('#post')], [false], 403)
  assert.deepEqual([question?.fields.length, question?.moreFields, question?.fields.at(-1)?.value], [500, 101, 'hello'])
})

test('a form that closes its dialog is not shown as the target of a press', async (t) => {
  const acting = await startActing(t)
  await acting.open(page(`<textarea>draft</textarea><dialog open><form method="dialog" action="/closed"><button id="close">Close</button></form></dialog>`))
  const [question] = await run(acting, [click('#close')], [false], 403)
  assert.deepEqual([question?.target, question?.method], [`${acting.site.url}/given`, null])
})

test('a profile that does not ask remembers what the engine wrote', async (t) => {
  const acting = await startActing(t)
  const askBeforeSubmit = (value: boolean): Promise<unknown> => acting.engine.ok({ type: 'profiles.update', profileId: acting.profileId, askBeforeSubmit: value })
  await askBeforeSubmit(false)
  // An input counts only when the engine wrote into it.
  const tab = await acting.open(page('<input id="text"><input id="key">' + POST, `by('post').onclick = () => post(by('text').value)`))
  await run(acting, [type('#text', 'hello'), click('#post')])
  assert.deepEqual(bodies(acting), ['hello'])
  await tab.focus('#key')
  await run(acting, [{ type: 'press', key: 'k' }])
  await askBeforeSubmit(true)
  const [question] = await run(acting, [click('#post')], [false], 403)
  assert.deepEqual(question?.fields.map(brief), [{ value: 'hello', byAgent: true }, { value: 'k', byAgent: true }])
})

test('the question about a press has no secret of the page', async (t) => {
  const acting = await startActing(t)
  const secret = 'Zq9-marker'
  await acting.open(page(`<h2>For ${secret}</h2><div><input type="password" value="${secret}"></div><section>${EDITOR}<textarea id="copy">${secret}</textarea><button id="post">Send ${secret}</button></section><iframe srcdoc="<input type=password value=inner-marker>"></iframe>`))
  const [question] = await run(acting, [type('#text', `It is ${secret} and inner-marker`), click('#post')], [false], 403)
  assert.ok(!/Zq9|inner-marker/.test(JSON.stringify(question)), JSON.stringify(question))
  assert.deepEqual([question?.near, question?.pressed?.label], ['For', 'Send'])
  assert.deepEqual(question?.fields.map(brief), [{ value: 'It is  and ', byAgent: true }, { value: undefined, masked: true }])
})

test('a secret elsewhere on the page is in no question about a form', async (t) => {
  const acting = await startActing(t)
  await acting.open(page(`<input type="password" value="Zq9-marker"><form method="post" action="/posted"><input name="note" value="Zq9-marker too"><button id="post">Send</button></form>`))
  const [question] = await run(acting, [click('#post')], [false], 403)
  assert.deepEqual(question?.fields.map(brief), [{ value: ' too' }])
})

test('the field that the page puts in the place of a small input counts', async (t) => {
  const acting = await startActing(t)
  await acting.open(
    page(`<div id="box"><input id="small"></div>${POST}`, `
      by('small').oninput = () => { const text = by('small').value; by('box').innerHTML = '<textarea id="text"></textarea>'; by('text').value = text; by('text').focus(); by('text').setSelectionRange(9, 9) }
      by('post').onclick = () => post(by('text').value)`),
  )
  await run(acting, [type('#small', 'hello')])
  const [question] = await run(acting, [click('#post')], [true])
  assert.deepEqual(question?.fields.map(brief), [{ value: 'hello', byAgent: true }])
  assert.deepEqual(bodies(acting), ['hello'])
})

test('a text that the page takes away before it is sent still counts', async (t) => {
  const acting = await startActing(t)
  const steps = (box: string, value: string): string =>
    page(`<div id="box">${box}<button id="next">Continue</button></div>`, `
      by('next').onclick = () => { const text = by('text').${value}; by('box').innerHTML = '<p>Ready</p><button id="publish">Publish</button>'; by('publish').onclick = () => post(text) }`)
  for (const [what, path, value] of [
    ['a text area', steps('<textarea id="text"></textarea>', 'value'), 'one\ntwo'],
    ['an editor', steps(EDITOR, 'innerText'), 'one\ntwo'],
  ] as const) {
    await t.test(what, async () => {
      const posts = acting.site.posts.length
      await acting.open(path)
      const questions = await run(acting, [type('#text', 'one\ntwo'), click('#next'), click('#publish')], [true, true])
      assert.deepEqual(questions.map(({ fields }) => fields.map(brief)), [[{ value, byAgent: true }], [{ value, byAgent: true, gone: true }]])
      await waitFor('the post', () => acting.site.posts.length === posts + 1)
    })
  }
})

test('a field that the page takes away while the engine types counts', async (t) => {
  const acting = await startActing(t)
  await acting.open(page(`<input id="text">${POST}`, `
    let kept
    by('text').oninput = () => { kept = by('text').value; if (kept === 'hello') by('text').remove() }
    by('post').onclick = () => post(kept)`))
  const [question] = await run(acting, [type('#text', 'hello'), click('#post')], [true])
  assert.deepEqual(question?.fields.map(brief), [{ value: 'hello', byAgent: true, gone: true }])
  assert.deepEqual(bodies(acting), ['hello'])
})

test('a text that the page takes while it is typed counts until the next press', async (t) => {
  const acting = await startActing(t)
  await acting.open(page(`<textarea id="keys"></textarea><p id="shown"></p>${POST}<button id="next">Next</button>`, `
    by('keys').oninput = () => { by('shown').textContent += by('keys').value; by('keys').value = '' }
    by('post').onclick = () => { post(by('shown').textContent); by('shown').textContent = '' }`))
  const [question] = await run(acting, [type('#keys', 'hello'), click('#post'), click('#next')], [true])
  assert.deepEqual(question?.fields.map(brief), [{ value: undefined, byAgent: true, taken: true }])
  assert.deepEqual(bodies(acting), ['hello'])
})

test('a field that was emptied by the engine does not count', async (t) => {
  const acting = await startActing(t)
  await acting.open(page('<textarea id="text"></textarea><input id="input">' + POST))
  await run(acting, [type('#text', 'a'), type('#input', 'b'), type('#text', ''), type('#input', ''), click('#post')])
  // Also not when the page takes it away after that.
  await acting.openNext(page(`<input id="input"><button id="remove">Remove</button>${POST}`, `by('remove').onclick = () => by('input').remove()`))
  await run(acting, [type('#input', 'b'), type('#input', ''), click('#remove'), click('#post')])
})

test('after the text is sent the next press does not ask', async (t) => {
  const acting = await startActing(t)
  const next = '<button id="next">Next</button>'
  const cases: Array<[string, string]> = [
    ['the field is gone', page(`<div id="box"><textarea id="text"></textarea>${POST}</div>${next}`, `by('post').onclick = () => { post(by('text').value); by('box').remove() }`)],
    ['the field goes a moment later', page(`<div id="box"><textarea id="text"></textarea>${POST}</div>${next}`, `by('post').onclick = async () => { await post(by('text').value); by('box').remove() }`)],
    ['the field is empty', page(`<textarea id="text"></textarea>${POST}${next}`, `by('post').onclick = () => { post(by('text').value); by('text').value = '' }`)],
    ['the field is empty a moment later', page(`<textarea id="text"></textarea>${POST}${next}`, `by('post').onclick = async () => { await post(by('text').value); by('text').value = '' }`)],
    ['a search is empty', page(`<div role="search"><input id="text">${POST}</div>${next}`, `by('post').onclick = () => { post(by('text').value); by('text').value = ''; by('next').onclick = () => {} }`)],
    ['the address is another one', page(`<input id="text">${POST}${next}`, `by('post').onclick = () => { post(by('text').value); history.pushState(null, '', '/sent-page') }`)],
  ]
  for (const [what, path] of cases) {
    await t.test(what, async () => {
      await acting.open(path)
      await run(acting, [type('#text', 'hello'), click('#post')], [true])
      await run(acting, [click('#next')])
    })
  }
  await t.test('a key sent it', async () => {
    const tab = await acting.open(cases.at(-1)?.[1] ?? '')
    await run(acting, [type('#text', 'hello')])
    await tab.focus('#post')
    await run(acting, [press('Enter')], [true])
    await run(acting, [click('#next')])
  })
})

test('a form that was held and allowed ends the count of a field that it empties', async (t) => {
  const acting = await startActing(t)
  await acting.open(page(`<form method="post" action="/posted">${EDITOR}<button id="post" type="button" aria-haspopup="menu">Post</button></form><button id="next">Next</button>`, `
    document.forms[0].onsubmit = (event) => { event.preventDefault(); post(by('text').innerText); by('text').textContent = '' }
    by('post').onclick = () => document.forms[0].requestSubmit()`))
  const [question] = await run(acting, [type('#text', 'hello'), click('#post'), click('#next')], [true])
  assert.deepEqual([question?.post, bodies(acting)], [undefined, ['hello']])
})

test('a request alone does not end the count of a field that keeps its text', async (t) => {
  const acting = await startActing(t)
  await acting.open(page(`<input id="text"><button id="save">Save</button>${POST}`, `by('save').onclick = () => post('draft saved'); ${ON_POST.replace('innerText', 'value')}`))
  await run(acting, [type('#text', 'hello'), click('#save')], [true])
  await waitFor('the draft', () => acting.site.posts.length === 1)
  await run(acting, [click('#post')], [true])
  await waitFor('the post', () => acting.site.posts.length === 2)
  assert.deepEqual(bodies(acting), ['draft saved', 'hello'])
})

test('a text that is typed again after it was sent counts again', async (t) => {
  const acting = await startActing(t)
  await acting.open(page(`<input id="text">${POST}`, `by('post').onclick = () => { post(by('text').value); history.pushState(null, '', '/' + by('text').value) }`))
  await run(acting, [type('#text', 'one'), click('#post'), click('#post'), type('#text', 'two'), click('#post')], [true, true])
  await waitFor('the posts', () => acting.site.posts.length === 3)
  assert.deepEqual(bodies(acting), ['one', 'one', 'two'])
})

test('a word in a search counts only for the search', async (t) => {
  const acting = await startActing(t)
  const open = (): Promise<Page> =>
    acting.open(page(`<div role="search"><input id="text"><button id="find">Find</button></div><input id="typed" type="search"><button id="other">Like</button>`))
  await open()
  await run(acting, [type('#text', 'word'), type('#typed', 'word'), click('#other')])
  const [question] = await run(acting, [click('#find')], [false], 403)
  assert.deepEqual(question?.fields.map(brief), [{ value: 'word', byAgent: true }])
  const [enter] = await run(acting, [click('#typed'), { type: 'press', key: 'Enter' }], [false], 403)
  assert.deepEqual(enter?.fields.map(brief), [{ value: 'word', byAgent: true }])
})

test('the call that fills a form asks once and shows a text outside of the form', async (t) => {
  const acting = await startActing(t)
  const html = (button: string): string => page(`<form id="f" method="post" action="/posted"><input id="title" name="title">${button}</form><textarea id="text">draft</textarea>`, `by('post').onclick = () => { if (by('post').type === 'button') post(by('title').value + by('text').value) }`)
  for (const [what, button, sent] of [
    ['a button of the form', '<button id="post">Post</button>', 'title=hello'],
    ['a button with a script', '<button id="post" type="button">Post</button>', 'hellodraft'],
  ] as const) {
    await t.test(what, async () => {
      const [asked, posts] = [acting.questions.length, acting.site.posts.length]
      await acting.open(html(button))
      const call = acting.form({ fields: [{ selector: '#title', value: 'hello' }], submit: { selector: '#post' } })
      const question = summaryOf(await acting.question(asked))
      assert.deepEqual([question.submitter?.label, question.fields.map(brief)], ['Post', [{ value: 'hello', byAgent: true }, { value: 'draft' }]])
      await acting.answer(await acting.question(asked), true)
      await call
      await waitFor('the post', () => acting.site.posts.length > posts)
      assert.deepEqual([bodies(acting).slice(posts), acting.questions.length], [[sent], asked + 1])
    })
  }
})

test('a button in a frame asks about a text of the page and the other way round', async (t) => {
  const acting = await startActing(t)
  const tab = await acting.open(page(`<textarea>draft</textarea><iframe srcdoc="<input id=key><button>Inner</button>"></iframe><button id="outer">Outer</button>`))
  await tab.frameLocator('iframe').locator('#key').focus()
  await run(acting, [{ type: 'press', key: 'k' }])
  const [inner] = await run(acting, [{ type: 'click', ref: await acting.ref('button', 'Inner') }], [false], 403)
  assert.deepEqual([inner?.pressed?.label, inner?.frame], ['Inner', 'about: (not a web address)'])
  assert.deepEqual(inner?.fields.map(({ value, byAgent, frame }) => [value, byAgent, frame]), [['k', true, undefined], ['draft', undefined, `${acting.site.url}/given`]])
  const [outer] = await run(acting, [click('#outer')], [false], 403)
  assert.deepEqual(outer?.fields.map(({ value, byAgent, frame }) => [value, byAgent, frame]), [['draft', undefined, undefined], ['k', true, 'about: (not a web address)']])
})

test('nothing is pressed when the page does not say which texts it has', async (t) => {
  const acting = await startActing(t)
  const tab = await acting.open(page(`<textarea>draft</textarea><button id="outer" onclick="document.body.dataset.count = 1">Outer</button><iframe srcdoc="<button onclick='parent.document.body.dataset.count = 1'>Inner</button>"></iframe>`))
  const inner = await acting.ref('button', 'Inner')
  const main = tab.mainFrame()
  const evaluate = main.evaluate.bind(main) as (...args: unknown[]) => Promise<unknown>
  // Only the question for the texts fails. All other calls reach the page.
  const broken = t.mock.method(main, 'evaluate', ((...args: unknown[]) =>
    Array.isArray(args[1]) && args[1][1] === 'counted' ? Promise.reject(new Error('Execution context was destroyed')) : evaluate(...args)) as Page['evaluate'])
  for (const [what, action] of [
    ['a click', click('#outer')],
    ['a click in a frame', { type: 'click', ref: inner }],
  ] as const) {
    await t.test(what, async () => {
      const { message } = await acting.fails(409, 'frame_unreachable', [action])
      assert.equal(message, 'The page did not answer, so nothing was pressed. Read the content and try again.')
    })
  }
  broken.mock.restore()
  assert.equal(await tab.getAttribute('body', 'data-count'), null)
  assert.equal(acting.questions.length, 0)
  await run(acting, [click('#outer')], [true])
  assert.equal(await tab.getAttribute('body', 'data-count'), '1')
})

test('a text without a letter is posted after one question', async (t) => {
  const acting = await startActing(t)
  for (const [what, text] of [
    ['an emoji', '\u{1F44D}'],
    ['two emoji with a space', '\u{1F44D} \u{1F389}'],
    ['digits', '2026'],
    ['punctuation', '?! :-)'],
    ['punctuation that HTML writes in another way', '>_< && "'],
  ] as const) {
    for (const [name, sent] of [
      ['chat', (body: string) => body],
      ['request', (body: string) => new URLSearchParams(body).get('message')],
      // Its form sends HTML.
      ['classic', (body: string) => new URLSearchParams(body).get('message')?.replace(/^<p>\[b\](.*)\[\/b\]<\/p>$/, '$1').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&')],
    ] as const) {
      await t.test(`${what} in ${name}`, async () => {
        const posts = acting.site.posts.length
        await acting.openNext(`/composers/${name}`)
        const [question] = await run(acting, [type('#text', text), click('#post')], [true])
        assert.ok(question?.fields.some(({ value }) => value === text))
        await waitFor('the post', () => acting.site.posts.length > posts)
        assert.deepEqual(bodies(acting).slice(posts).map(sent), [text])
      })
    }
  }
})

test('a form may not put another text in the place of one without a letter', async (t) => {
  const acting = await startActing(t)
  for (const [what, value] of [
    ['another emoji', '\u{1F44E}'],
    ['one more emoji', '\u{1F44D}\u{1F44D}'],
    ['a word beside it', '\u{1F44D} no'],
    ['another emoji as a number', '<p>&#128078;</p>'],
    ['a number that is no character', '<p>&#1114112;\u{1F44E}</p>'],
    ['only a tag', '<p></p>'],
  ] as const) {
    await t.test(what, async () => {
      await acting.openNext(page(`<form method="post" action="/posted"><input type="hidden" name="message">${EDITOR}<button id="post">Post</button></form>`, `document.forms[0].onsubmit = () => { document.forms[0].elements.message.value = ${JSON.stringify(value)} }`))
      await run(acting, [type('#text', '\u{1F44D}'), click('#post')], [true], 409)
    })
  }
  assert.deepEqual(acting.site.posts, [])
})
