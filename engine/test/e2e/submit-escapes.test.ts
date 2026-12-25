import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Limits } from '../../src/limits.ts'
import type { ApprovalRequest } from '../../src/protocol.ts'
import type { SummaryField } from '../../src/submit-summary.ts'
import type { Acting } from '../helpers/acting.ts'
import { startActing } from '../helpers/acting.ts'
import { waitFor } from '../helpers/wait.ts'
import { given } from '../site/server.ts'

const click = (selector: string): object => ({ type: 'click', selector })
const wait = (ms: number): object => ({ type: 'wait', ms })

const FORM = `<form id="f" method="post" action="/posted"><input id="t" name="t" value="1"><button id="s" name="act" value="save">Save</button></form>`
const GO = `<button id="go" type="button">Go</button>`
/** A page whose script knows its elements by their ids. */
const scripted = (html: string, script: string): string => given(`${html}<script>const by = (id) => document.getElementById(id);${script}</script>`)
const onGo = (script: string): string => `by('go').onclick = () => { ${script} };`

/** Watching the page for as long as the engine really does. */
const start = (t: TestContext, limits: Partial<Limits> = {}): Promise<Acting> => startActing(t, { submitMs: 500, ...limits })

/** Runs the actions, denies the question that has to come and checks that nothing was sent. */
async function asksFirst(acting: Acting, actions: object[]): Promise<ApprovalRequest> {
  const [asked, posts] = [acting.questions.length, acting.site.posts.length]
  const denied = acting.fails(403, 'approval_denied', actions)
  const question = await acting.question(asked)
  await acting.answer(question, false)
  await denied
  await sleep(100)
  assert.deepEqual([acting.questions.length, acting.site.posts.length], [asked + 1, posts])
  return question
}

test('a call that ends early still stops what the page sends a moment later', async (t) => {
  const acting = await start(t)
  const late = scripted(FORM + GO, onGo(`document.title = 'clicked'; setTimeout(() => by('f').requestSubmit(by('s')), 300)`))
  const nothingSent = async (): Promise<void> => {
    await sleep(700)
    assert.deepEqual([acting.site.posts, acting.questions], [[], []])
  }
  await t.test('an error in the middle of a list', async () => {
    const page = await acting.open(late)
    await acting.fails(404, 'element_not_found', [click('#go'), click('#nothing')])
    await nothingSent()
    // Then the user can send it.
    await page.click('#s')
    await waitFor('the post of the user', () => acting.site.posts.length === 1, 2_000)
    acting.site.posts.length = 0
  })
  await t.test('a form that is refused half way', async (t) => {
    // The form comes after the error. While the first field is still being typed the engine would ask about it.
    const acting = await start(t, { submitMs: 5_000 })
    const page = await acting.open(scripted(`<form id="f" method="post" action="/posted"><input id="t" name="t"><input id="u"></form>`, `by('t').oninput = () => by('u').remove()`))
    await acting.formFails(404, 'element_not_found', { fields: [{ selector: '#t', value: 'a' }, { selector: '#u', value: 'b' }] })
    await page.evaluate(`document.getElementById('f').requestSubmit()`)
    await sleep(700)
    assert.deepEqual([acting.site.posts, acting.questions], [[], []])
  })
  await t.test('a client that leaves', async () => {
    const page = await acting.open(late)
    const client = new AbortController()
    const call = acting.agent.call('POST', `/tabs/${acting.tabId}/actions`, { body: { actions: [click('#go')] }, signal: client.signal })
    await waitFor('the click', async () => (await page.title()) === 'clicked')
    client.abort()
    await assert.rejects(call)
    await nothingSent()
  })
})

test('an action that waited in vain still stops what the page sends a moment later', async (t) => {
  const acting = await start(t, { submitMs: 8_000 })
  const page = await acting.open(scripted(FORM + GO, onGo(`setTimeout(() => { document.title = 'sending'; by('f').requestSubmit(by('s')) }, 5000)`)))
  await acting.fails(504, 'timeout', [click('#go'), { type: 'wait', selector: '#nothing' }], { timeoutMs: 4_000 })
  assert.notEqual(await page.title(), 'sending')
  await waitFor('the submit', async () => (await page.title()) === 'sending')
  await sleep(3_500)
  assert.deepEqual([acting.site.posts, acting.questions], [[], []])
})

test('a form that moved from one frame to another is still a form', async (t) => {
  const acting = await start(t)
  const inside = given(`<form method="post" action="/posted"><input name="x" value="1"><button id="b" name="b" value="1">B</button></form><div id="place"></div>`)
  const html = `<div id="h"></div><button id="mv" type="button">Move</button><iframe id="i" src="${inside}"></iframe>`
  const move = `by('h').append(by('i').contentDocument.forms[0])`
  await t.test('and its button asks', async () => {
    const page = await acting.open(scripted(html, `by('mv').onclick = () => ${move}`))
    // The engine has seen the form where it was.
    await acting.content()
    await page.evaluate(`document.getElementById('mv').click()`)
    const { summary } = await asksFirst(acting, [click('#b')])
    assert.deepEqual([summary.method, (summary.submitter as { name: string }).name], ['POST', 'b'])
    await asksFirst(acting, [{ type: 'type', selector: '[name=x]', text: 'q' }, { type: 'press', key: 'Enter' }])
  })
  await t.test('and its button still decides how it is sent', async () => {
    const dialog = given(`<form method="dialog"><input name="x" value="1"><button id="b" formmethod="post" formaction="/posted">B</button></form>`)
    const page = await acting.open(scripted(html.replace(inside, dialog), `by('mv').onclick = () => ${move}`))
    await acting.content()
    await page.evaluate(`document.getElementById('mv').click()`)
    const { summary } = await asksFirst(acting, [click('#b')])
    assert.equal(summary.method, 'POST')
  })
  for (const [way, script] of [
    ['out of the frame', `const form = by('i').contentDocument.forms[0]; by('h').append(form); form.requestSubmit()`],
    ['into the frame', `const form = document.querySelector('form'); by('i').contentDocument.getElementById('place').append(form); form.requestSubmit()`],
  ] as const) {
    await t.test(`and is held when one action moves it ${way} and sends it`, async () => {
      await acting.open(scripted((way === 'into the frame' ? FORM : '') + html, `by('mv').onclick = () => { ${script} }`))
      await acting.content()
      await asksFirst(acting, [click('#mv')])
    })
  }
})

test('a dialog form that its own handler turns into another one is held', async (t) => {
  const acting = await start(t)
  const dialog = FORM.replace('"post"', '"dialog"')
  for (const [what, html, handler] of [
    ['the method of the form', dialog, `by('f').method = 'post'`],
    ['the method of the button', FORM.replace('id="s"', 'id="s" formmethod="dialog"'), `by('s').removeAttribute('formmethod')`],
    ['in a handler that keeps the event to itself', dialog, `by('f').method = 'post'; event.stopPropagation()`],
  ] as const) {
    await t.test(what, async () => {
      await acting.open(scripted(html, `by('f').addEventListener('submit', (event) => { ${handler} })`))
      const { summary } = await asksFirst(acting, [click('#s')])
      assert.equal(summary.method, 'POST')
    })
  }
  await t.test('in a shadow root', async () => {
    const page = await acting.open(scripted('<div id="h"></div>', `const root = by('h').attachShadow({ mode: 'open' }); root.innerHTML = ${JSON.stringify(dialog)}; root.querySelector('form').addEventListener('submit', (event) => { event.target.method = 'post' })`))
    await page.locator('#t').focus()
    await asksFirst(acting, [{ type: 'press', key: 'Tab' }, { type: 'press', key: 'Space' }])
  })
})

test('a page can not change a form after the user allowed it', async (t) => {
  const acting = await start(t)
  const html = FORM.replace('<button', '<input type="hidden" id="to" name="to" value="alice"><button') + GO
  const changes: Array<[string, string]> = [
    ['a value', `by('to').value = 'mallory'`],
    ['the address', `by('f').action = '/posted/else'`],
    ['the method', `by('f').method = 'get'`],
    ['the button', `by('s').value = 'other'`],
    ['what the button sends', `by('s').disabled = true`],
    ['a value, and keeps the event to itself', `by('to').value = 'mallory'; event.stopPropagation()`],
    ['a value in a handler that comes last', `addEventListener('submit', () => { by('to').value = 'mallory' })`],
  ]
  for (const [what, change] of changes) {
    await t.test(what, async () => {
      await acting.open(scripted(html, `by('f').addEventListener('submit', (event) => { ${change} }); ${onGo(`by('f').requestSubmit(by('s'))`)}`))
      for (const selector of ['#s', '#go']) {
        const asked = acting.questions.length
        await acting.page.reload()
        const stale = acting.fails(409, 'approval_stale', [click(selector)])
        await acting.answer(await acting.question(asked), true)
        assert.match((await stale).message, /Nothing was sent/)
        assert.equal(acting.questions.length, asked + 1)
      }
    })
  }
  await sleep(100)
  assert.deepEqual([acting.site.posts, acting.site.asked.filter((path) => path.startsWith('/posted'))], [[], []])
})

test('a form that the page sends again a moment after Allow is a new question', async (t) => {
  const acting = await start(t)
  await acting.open(scripted(`${FORM.replace('<form', '<form target="x"')}<iframe name="x"></iframe>${GO}`, `${onGo(`by('f').requestSubmit()`)} by('f').onsubmit = () => { setTimeout(() => by('f').requestSubmit(by('s')), 300) }`))
  const denied = acting.fails(403, 'approval_denied', [click('#go')])
  await acting.answer(await acting.question(), true)
  await acting.answer(await acting.question(1), false)
  await denied
  await sleep(400)
  assert.deepEqual(acting.site.posts, [{ path: '/posted', body: 't=1' }])
})

test('what pages do with a form they send does not stop it', async (t) => {
  const acting = await start(t)
  const unnamed = FORM.replace(' name="act" value="save"', '')
  for (const [what, html, handler, post] of [
    ['a button without a name that is disabled', unnamed, `by('s').disabled = true`, { path: '/posted', body: 't=1' }],
    ['a page that sends the data itself', FORM, `event.preventDefault(); fetch('/fetched', { method: 'POST', body: by('t').value }); by('t').value = ''`, { path: '/fetched', body: '1' }],
  ] as const) {
    await t.test(what, async () => {
      const [asked, posts] = [acting.questions.length, acting.site.posts.length]
      await acting.open(scripted(html, `by('f').addEventListener('submit', (event) => { ${handler} })`))
      const call = acting.act([click('#s')])
      await acting.answer(await acting.question(asked), true)
      assert.equal((await call).results[0]?.submitted, true)
      await waitFor('the post', () => acting.site.posts.length > posts)
      assert.deepEqual(acting.site.posts.slice(posts), [post])
    })
  }
})

test('the guard comes back when a page loses it in the middle of an action', async (t) => {
  const acting = await start(t)
  const written = JSON.stringify(FORM)
  const root = (mode: string): string => `const root = by('h').attachShadow({ mode: '${mode}' }); root.innerHTML = ${written}`
  const cases: Array<[string, string, object[]]> = [
    ['a page that writes itself anew', `document.open(); document.write(${written}); document.close(); setTimeout(() => document.forms[0].requestSubmit(), 200)`, []],
    ['a frame that is written anew', `const other = by('i').contentDocument; other.open(); other.write(${written}); other.close(); setTimeout(() => other.forms[0].requestSubmit(), 200)`, []],
    ['a page that writes itself anew during a wait', `document.open(); document.write(${written}); document.close(); setTimeout(() => document.forms[0].requestSubmit(), 900)`, [wait(1_500)]],
    ['a new shadow root', `${root('open')}; setTimeout(() => root.querySelector('form').requestSubmit(), 200)`, []],
    ['a new closed shadow root', `${root('closed')}; setTimeout(() => root.querySelector('form').requestSubmit(), 200)`, []],
    ['a closed shadow root that comes during a wait', `setTimeout(() => { ${root('closed')}; setTimeout(() => root.querySelector('form').requestSubmit(), 400) }, 700)`, [wait(1_800)]],
  ]
  for (const [what, script, more] of cases) {
    await t.test(what, async () => {
      await acting.open(scripted(`${GO}<div id="h"></div><iframe id="i" src="/"></iframe><p>&lt;form&gt;</p>`, onGo(script)))
      await asksFirst(acting, [click('#go'), ...more])
    })
  }
  await t.test('a page that writes itself anew while the user is asked', async () => {
    const [asked, posts] = [acting.questions.length, acting.site.posts.length]
    const page = await acting.open(scripted(FORM + `<button id="mv" type="button">Move</button>`, `by('mv').onclick = () => { document.open(); document.write(${written}); document.close(); setTimeout(() => document.forms[0].requestSubmit(), 200) }`))
    const denied = acting.fails(403, 'approval_denied', [click('#s')])
    const question = await acting.question(asked)
    await page.evaluate(`document.getElementById('mv').click()`)
    await sleep(400)
    await acting.answer(question, false)
    await denied
    assert.equal(acting.site.posts.length, posts)
  })
})

test('a page that said it would leave and stayed is still guarded later in the call', async (t) => {
  const acting = await start(t)
  await acting.open(scripted(FORM + GO, onGo(`setTimeout(() => { location = '/no-content' }, 300); setTimeout(() => by('f').requestSubmit(by('s')), 11000)`)))
  await asksFirst(acting, [click('#go'), wait(12_000)])
})

test('a tab that an action opened is guarded for the rest of the call', async (t) => {
  const acting = await start(t)
  const popup = given(`${FORM}<script>setTimeout(() => document.forms[0].requestSubmit(document.getElementById('s')), 400)</script>`)
  const opener = given(`<a id="l" href="${popup.replaceAll('&', '&amp;')}" target="_blank">Open</a>`)
  await t.test('and its form is asked about', async () => {
    await acting.open(opener)
    const question = await asksFirst(acting, [click('#l'), wait(1_500)])
    assert.equal(question.url, `${acting.site.url}/given`)
  })
  await t.test('and goes out after Allow', async () => {
    const asked = acting.questions.length
    await acting.open(opener)
    const call = acting.act([click('#l'), wait(1_500)])
    await acting.answer(await acting.question(asked), true)
    const { results } = await call
    assert.deepEqual(results.map(({ submitted }) => submitted), [undefined, true])
    assert.deepEqual([acting.site.posts, acting.questions.length], [[{ path: '/posted', body: 't=1&act=save' }], asked + 1])
  })
  await t.test('until a call of its own begins', async () => {
    const [asked, posts] = [acting.questions.length, acting.site.posts.length]
    await acting.open(given(`<a id="l" href="${given(FORM + GO + `<script>document.getElementById('go').onclick = () => document.getElementById('f').requestSubmit()</script>`).replaceAll('"', '&quot;')}" target="_blank">Open</a>`))
    const ids = async (): Promise<string[]> => (await acting.agent.tabs('work')).map(({ id }) => id)
    const known = await ids()
    const first = acting.act([click('#l'), wait(2_500)])
    const popup = await waitFor('the new tab', async () => (await ids()).find((id) => !known.includes(id)))
    const second = acting.agent.call('POST', `/tabs/${popup}/actions`, { body: { actions: [click('#go')] } })
    const question = await acting.question(asked)
    // The first call ends while the form of the second one is held. It is not its business any more.
    const { results } = await first
    assert.equal(results.some(({ submitted }) => submitted), false)
    assert.equal(acting.questions.length, asked + 1)
    await acting.answer(question, true)
    assert.equal((await second).status, 200)
    assert.deepEqual([acting.site.posts.length, acting.questions.length], [posts + 1, asked + 1])
  })
})

test('a held form is not sent without the button that the user saw', async (t) => {
  const acting = await start(t)
  const cases: Array<[string, string, string]> = [
    ['disabled right after the click', `by('f').requestSubmit(by('s')); setTimeout(() => { by('s').disabled = true })`, ''],
    ['disabled while the user is asked', `by('f').requestSubmit(by('s'))`, `.disabled = true`],
    ['of another type', `by('f').requestSubmit(by('s'))`, `.type = 'button'`],
    ['of another form', `by('f').requestSubmit(by('s'))`, `.setAttribute('form', 'zz')`],
  ]
  for (const [what, script, change] of cases) {
    await t.test(what, async () => {
      const page = await acting.open(scripted(FORM + GO, onGo(script)))
      const stale = acting.fails(409, 'approval_stale', [click('#go')])
      const question = await acting.question(acting.questions.length)
      if (change !== '') await page.evaluate(`document.getElementById('s')${change}`)
      await acting.answer(question, true)
      await stale
    })
  }
  await sleep(100)
  assert.deepEqual(acting.site.posts, [])
})

test('the choices of a list are compared one by one', async (t) => {
  const acting = await start(t)
  const page = await acting.open(
    given(`<form method="post" action="/posted"><select id="m" name="m" multiple><option selected>a, b</option><option selected>c</option><option>a</option><option>b, c</option></select><button id="s">Save</button></form>`),
  )
  const stale = acting.fails(409, 'approval_stale', [click('#s')])
  const question = await acting.question()
  const [field] = question.summary.fields as SummaryField[]
  assert.deepEqual([field?.value, field?.values], ['a, b, c', ['a, b', 'c']])
  await page.evaluate(`{ const { options } = document.getElementById('m'); for (const [n, option] of [...options].entries()) option.selected = n > 1 }`)
  await acting.answer(question, true)
  await stale
  assert.deepEqual(acting.site.posts, [])
})
