import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Limits } from '../../src/limits.ts'
import { FIRST_KEY } from '../../src/page-tools.ts'
import type { ApprovalRequest } from '../../src/protocol.ts'
import type { SummaryField } from '../../src/submit-summary.ts'
import type { Acting } from '../helpers/acting.ts'
import { startActing } from '../helpers/acting.ts'
import { captureLog } from '../helpers/log.ts'
import type { Page } from '../helpers/user.ts'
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

/** Clicks Save, makes the change while the user is asked and allows the form. */
async function allowed(acting: Acting, change = ''): Promise<{ status: number; code: string | undefined; submitted: boolean | undefined; asked: number; posts: string[]; newPages: number }> {
  const { page } = acting
  const [asked, posts, pages] = [acting.questions.length, acting.site.posts.length, page.context().pages().length]
  const save = { type: 'click', ref: await acting.ref('button', 'Save') }
  const call = acting.agent.call('POST', `/tabs/${acting.tabId}/actions`, { body: { actions: [save] } })
  const question = await acting.question(asked)
  if (change !== '') await page.evaluate(change)
  await acting.answer(question, true)
  const { status, body } = await call
  if (status === 200) await waitFor('the post', () => acting.site.posts.length > posts)
  await sleep(300)
  const { error, results } = body as { error?: { code: string }; results?: Array<{ submitted?: boolean }> }
  return {
    status,
    code: error?.code,
    submitted: results?.[0]?.submitted,
    asked: acting.questions.length - asked,
    posts: acting.site.posts.slice(posts).map((post) => post.body),
    newPages: page.context().pages().length - pages,
  }
}
const STALE = { status: 409, code: 'approval_stale', submitted: undefined, asked: 1, posts: [], newPages: 0 }
const SENT = { status: 200, code: undefined, submitted: true, asked: 1, posts: ['t=1&act=save'], newPages: 0 }

test('a call that ends early still stops what the page sends a moment later', async (t) => {
  await t.test('an error in the middle of a list', async (t) => {
    // The guard stays this long after the click, so that the form comes in that time on a slow computer too.
    const submitMs = 5_000
    const acting = await start(t, { submitMs })
    // Later than the error itself waits for what the page sends, so that only the guard can stop it.
    const page = await acting.open(scripted(FORM + GO, onGo(`setTimeout(() => { document.title = 'sending'; by('f').requestSubmit(by('s')) }, 1_000)`)))
    await acting.fails(404, 'element_not_found', [click('#go'), click('#nothing')])
    await waitFor('the submit', async () => (await page.title()) === 'sending' || acting.site.posts.length > 0)
    await sleep(700)
    assert.deepEqual([acting.site.posts, acting.questions], [[], []])
    // Then the user can send it. The next call on the tab waits for the end of the guard.
    await acting.content()
    await page.click('#s')
    await waitFor('the post of the user', () => acting.site.posts.length === 1, 2_000)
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
  await t.test('a client that leaves', async (t) => {
    // The guard stays this long after the click, so that the form comes in that time on a slow computer too.
    const submitMs = 5_000
    const acting = await start(t, { submitMs })
    const log = captureLog(t)
    const page = await acting.open(scripted(FORM + GO, onGo(`document.title = 'clicked'`)))
    // It stays as long for a page that has just come. Here only the click may keep it.
    await sleep(submitMs)
    const client = new AbortController()
    const call = acting.agent.call('POST', `/tabs/${acting.tabId}/actions`, { body: { actions: [click('#go')] }, signal: client.signal })
    await waitFor('the click', async () => (await page.title()) === 'clicked')
    client.abort()
    await assert.rejects(call)
    await waitFor('the engine to hear that the client has left', () => / route=\/v1\/tabs\/:id\/actions status=499 /.test(log()))
    await page.evaluate(`setTimeout(() => { document.title = 'sending'; document.getElementById('f').requestSubmit(document.getElementById('s')) }, 1_000)`)
    await waitFor('the submit', async () => (await page.title()) !== 'clicked')
    await sleep(700)
    assert.deepEqual([acting.site.posts, acting.questions], [[], []])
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
        assert.match((await stale).message, /This call sent nothing after that\./)
        assert.equal(acting.questions.length, asked + 1)
      }
    })
  }
  await sleep(100)
  assert.deepEqual([acting.site.posts, acting.site.asked.filter((path) => path.startsWith('/posted'))], [[], []])
})

test('a form is checked after its handlers also when one of them sends a dialog form', async (t) => {
  const acting = await start(t)
  const html = `${FORM}<form id="c" method="dialog"></form><form id="d" method="dialog"></form>`
  const send = `by('c').requestSubmit()`
  const change = `by('t').value = 'mallory'`
  const handler = (script: string): string => `by('f').addEventListener('submit', () => { ${script} });`
  for (const [what, script, expected] of [
    ['before the change', handler(`${send}; ${change}`), STALE],
    ['after the change', handler(`${change}; ${send}`), STALE],
    ['and the change comes in the last handler', `${handler(send)} addEventListener('submit', (event) => { if (event.target === by('f')) ${change} })`, STALE],
    ['whose handler sends one more', `by('c').addEventListener('submit', () => by('d').requestSubmit()); ${handler(`${send}; ${change}`)}`, STALE],
    ['whose event is stopped at once', `by('c').addEventListener('submit', (event) => event.stopImmediatePropagation()); ${handler(`${send}; ${change}`)}`, STALE],
    ['and nothing changes', handler(send), SENT],
    ['twice and nothing changes', handler(`${send}; ${send}`), SENT],
  ] as const) {
    await t.test(what, async () => {
      await acting.openNext(scripted(html, script))
      assert.deepEqual(await allowed(acting), expected)
    })
  }
})

test('a submit event that the page fires once more does not change the answer about its form', async (t) => {
  const acting = await start(t)
  // The message of the click handler arrives after the form went and before the engine hears of it.
  await acting.open(
    scripted(
      FORM,
      `let sent; by('f').addEventListener('submit', (event) => { sent ??= event }); const { port1, port2 } = new MessageChannel(); port1.onmessage = () => { by('t').value = 'mallory'; by('f').dispatchEvent(sent) }; by('s').onclick = () => port2.postMessage(null)`,
    ),
  )
  assert.deepEqual(await allowed(acting), SENT)
})

/** A script that adds this to the page. */
const adds = (html: string, to = 'document.head'): string => `${to}.insertAdjacentHTML('beforeend', ${JSON.stringify(html)})`
const NEW_TAB = '<base target="_blank">'
const FRAMED = `<iframe id="i" srcdoc="${FORM.replaceAll('"', '&quot;')}"></iframe>`

test('a form that would go to another window than before the question is not sent', async (t) => {
  const acting = await start(t)
  for (const [what, html, change] of [
    ['a new default target', FORM, adds(NEW_TAB)],
    ['a default target that is taken away', NEW_TAB + FORM, `document.querySelector('base').remove()`],
    ['a new default target and a button with an empty one', FORM.replace('id="s"', 'id="s" formtarget=""'), adds(NEW_TAB)],
    ['a new default target and a form with an empty one', FORM.replace('id="f"', 'id="f" target=""'), adds(NEW_TAB)],
    ['a new default target behind an element of that name in an image', `<svg><base target="_self"></base></svg>${FORM}`, adds(NEW_TAB, 'document.body')],
    ['a new default target in front of the one that counted', `<base target="_self">${FORM}`, `document.head.insertAdjacentHTML('afterbegin', '${NEW_TAB}')`],
    ['a new default target in the frame of the form', FRAMED, adds('<base target="_top">', `document.getElementById('i').contentDocument.head`)],
  ] as const) {
    await t.test(what, async () => {
      await acting.openNext(given(html))
      assert.deepEqual(await allowed(acting, change), STALE)
    })
  }
  await t.test('a new default target from the submit handler', async () => {
    await acting.openNext(scripted(FORM, `by('f').addEventListener('submit', () => { ${adds(NEW_TAB)} })`))
    assert.deepEqual(await allowed(acting), STALE)
  })
})

test('a form that goes to the same window as before the question is sent', async (t) => {
  const acting = await start(t)
  const inPage = (page: Page): string => page.url()
  const inFrame = (page: Page): string | undefined => page.frames()[1]?.url()
  for (const [what, html, change, where] of [
    ['a default target that says what counts without one', FORM, adds('<base target="_self">'), inPage],
    ['a new default target and a form with its own', `${FORM.replace('id="f"', 'id="f" target="x"')}<iframe name="x"></iframe>`, adds(NEW_TAB), inFrame],
    ['a base without a target', FORM, adds('<base href="/">'), inPage],
    ['a new default target behind an empty one', `<base target="">${FORM}`, adds(NEW_TAB, 'document.body'), inPage],
    ['a base in a shadow root', `${FORM}<div id="h"></div>`, `document.getElementById('h').attachShadow({ mode: 'open' }).innerHTML = '${NEW_TAB}'`, inPage],
    ['a new default target in the page around the frame of the form', FRAMED, adds(NEW_TAB), inFrame],
  ] as const) {
    await t.test(what, async () => {
      const page = await acting.openNext(given(html))
      assert.deepEqual(await allowed(acting, change), SENT)
      await waitFor('the answer in the right window', () => where(page)?.endsWith('/posted'))
    })
  }
  await t.test('a default target that was there from the start', async () => {
    await acting.openNext(given(NEW_TAB + FORM))
    assert.deepEqual(await allowed(acting), { ...SENT, newPages: 1 })
    await waitFor('the answer in the new tab', () => acting.page.url().endsWith('/posted'))
  })
  await t.test('a default target that is written in other letters', async () => {
    await acting.openNext(given(NEW_TAB + FORM))
    assert.deepEqual(await allowed(acting, `document.querySelector('base').target = '_BLANK'`), { ...SENT, newPages: 1 })
  })
})

test('a form that the page sends again a moment after Allow is a new question', async (t) => {
  const acting = await start(t)
  await acting.open(scripted(`${FORM.replace('<form', '<form target="x"')}<iframe name="x"></iframe>${GO}`, `${onGo(`by('f').requestSubmit()`)} by('f').onsubmit = () => { setTimeout(() => by('f').requestSubmit(by('s')), 300) }`))
  const denied = acting.fails(403, 'approval_denied', [click('#go')])
  await acting.answer(await acting.question(), true)
  await acting.answer(await acting.question(1), false)
  await denied
  await waitFor('the post', () => acting.site.posts.length > 0)
  // Time for one that nobody has allowed.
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

test('a page or a frame that goes for good can not send a form on its way out', async (t) => {
  const acting = await start(t)
  // The browser fires visibilitychange after pagehide.
  const leaving = (target: string): string =>
    `<iframe id="i" srcdoc="<form method=post action=/posted target=${target}><input name=x value=1></form><script>addEventListener('visibilitychange', () => { parent.document.title = 'left'; document.forms[0].requestSubmit() })</script>"></iframe><iframe name="other"></iframe>${GO}`
  for (const [what, target, script] of [
    ['a frame that is taken out and sends into another frame', 'other', `by('i').remove()`],
    ['a frame that is taken out and sends into the page', '_top', `by('i').remove()`],
    ['a frame that gets another page', 'other', `by('i').removeAttribute('srcdoc'); by('i').src = '/text?n=1'`],
  ] as const) {
    await t.test(what, async () => {
      const posts = acting.site.posts.length
      const page = await acting.openNext(scripted(leaving(target), onGo(script)))
      await acting.act([click('#go'), wait(800)])
      assert.deepEqual([await page.title(), acting.site.posts.slice(posts), acting.questions], ['left', [], []])
    })
  }
  await t.test('a page that sends into a tab that it opened', async () => {
    const posts = acting.site.posts.length
    const page = await acting.openNext(
      scripted(
        `${FORM.replace('id="f"', 'id="f" target="w"')}${GO}<a id="link" href="/text?n=2">Leave</a>`,
        `${onGo(`open('/text?n=1', 'w')`)} let isLeaving = false; addEventListener('pagehide', () => { isLeaving = true }); addEventListener('visibilitychange', () => { if (!isLeaving) return; localStorage.left = 'yes'; by('f').requestSubmit(by('s')) })`,
      ),
    )
    const { url } = await acting.act([click('#go'), click('#link'), wait(800)])
    assert.match(url, /n=2$/)
    assert.deepEqual([await page.evaluate('localStorage.left'), acting.site.posts.slice(posts), acting.questions], ['yes', [], []])
  })
})

test('a form is held in a page that leaves and comes back in one call', async (t) => {
  const acting = await start(t)
  const next = scripted(GO, onGo('history.back()'))
  await acting.open(scripted(`${FORM}<a id="link" href="${next.replaceAll('"', '&quot;')}">Next</a>`, `addEventListener('pageshow', (event) => { if (event.persisted) by('f').requestSubmit(by('s')) })`))
  await asksFirst(acting, [click('#link'), click('#go'), wait(1_000)])
})

const SEND = `by('f').requestSubmit(by('s'))`
/** The next page. Its button goes back to the one before. */
const BACK = scripted(`<button id="back" type="button">Back</button>`, `by('back').onclick = () => history.back()`)
const NEXT = `location = ${JSON.stringify(BACK)}`
/** Runs this when the browser shows the page that it has kept. A page that is loaded anew never does it. */
const whenBack = (script: string): string => `addEventListener('pageshow', (event) => { if (event.persisted) { ${script} } });`
const SENDS_LATER = whenBack(`setTimeout(() => ${SEND}, 1000)`)
/** The first press of Save sends nothing and goes to the next page. */
const leaves = (next = NEXT): string => `let hasLeft = false; by('s').onclick = (event) => { if (hasLeft) return; hasLeft = true; event.preventDefault(); ${next} };`
const appears = (selector: string): object => ({ type: 'wait', selector })
const goBack = [appears('#back'), click('#back')]
/** Far longer than a page needs to send its form. The answer no ends the call and the wait with it. */
const LONG = wait(5_000)

/** Marks the page, so that `isKept` can tell it from one that was loaded anew. */
const mark = (page: Page): Promise<unknown> => page.evaluate('globalThis.kept = true')
const isKept = (page: Page): Promise<unknown> => page.evaluate('globalThis.kept === true')

/** Runs the actions and answers yes to their first question. The page goes to the next one and nothing is sent. */
async function leavesWithYes(acting: Acting, page: Page, actions: object[]): Promise<void> {
  const [asked, posts] = [acting.questions.length, acting.site.posts.length]
  const call = acting.act(actions)
  await acting.answer(await acting.question(asked), true)
  await call
  await page.locator('#back').waitFor()
  assert.deepEqual([acting.questions.length, acting.site.posts.length], [asked + 1, posts])
}

/** Runs the actions in one call, answers yes to the first question and no to the one that has to come after it. */
async function asksAgain(acting: Acting, actions: object[]): Promise<void> {
  const [asked, posts] = [acting.questions.length, acting.site.posts.length]
  const denied = acting.fails(403, 'approval_denied', actions)
  await acting.answer(await acting.question(asked), true)
  await acting.answer(await acting.question(asked + 1), false)
  await denied
  await sleep(100)
  assert.deepEqual([acting.questions.length, acting.site.posts.length], [asked + 2, posts])
}

test('a yes that was not used is gone when its page comes back', async (t) => {
  const framed = scripted(FORM, leaves(`top.${NEXT}`) + SENDS_LATER)
  for (const [what, html, before, after, isOneCall] of [
    ['and the page sends the form in a later call', scripted(FORM, leaves() + SENDS_LATER), [], [LONG], false],
    ['and a later call clicks the button again', scripted(FORM, leaves()), [], [appears('#s'), click('#s')], false],
    ['and the page sends the form in the same call', scripted(FORM, leaves() + SENDS_LATER), [], [LONG], true],
    ['and a later call presses a button that sends no form', scripted(`<input id="t"><button id="s" type="button">Save</button>`, `by('s').onclick = () => { ${NEXT} }`), [{ type: 'type', selector: '#t', text: 'hello' }], [appears('#s'), click('#s')], false],
    ['and the form is in a frame that moved the whole page on', given(`<iframe src="${framed}"></iframe>`), [], [LONG], false],
  ] as const) {
    await t.test(what, async (t) => {
      const acting = await start(t)
      const page = await acting.open(html)
      await mark(page)
      const first = [...before, { type: 'click', ref: await acting.ref('button', 'Save') }]
      if (isOneCall) await asksAgain(acting, [...first, ...goBack, ...after])
      else {
        await leavesWithYes(acting, page, first)
        await asksFirst(acting, [...goBack, ...after])
      }
      assert.equal(await isKept(page), true)
    })
  }
})

/** The page keeps every event about its leaving from all listeners that come after this script. */
const SILENT = `const silence = (event) => event.stopImmediatePropagation(); addEventListener('pagehide', silence, true); for (const type of ['visibilitychange', 'freeze', 'resume']) document.addEventListener(type, silence, true);`

test('a yes that was not used is gone when its page kept the news of its leaving to itself', async (t) => {
  const sendsAtOnce = whenBack(`if (hasLeft) ${SEND}`)
  const again = [appears('#s'), click('#s')]
  // The other page comes back by itself.
  const returns = given(`<script>addEventListener('pageshow', () => setTimeout(() => history.back(), 50))</script>`)
  const wanders = `let returns = 0; const wander = () => { if (returns < 30) by('away').click(); else document.title = 'returned' }; ${whenBack(`returns++; if (returns <= 30) setTimeout(wander, 50)`)} ${onGo('wander()')}`
  for (const [what, script, after, isOneCall, hasWandered] of [
    ['and the page sends the form at once in a later call', sendsAtOnce, [LONG], false, false],
    ['and the page sends the form at once in the same call', sendsAtOnce, [LONG], true, false],
    ['and the same call clicks the button again', '', again, true, false],
    ['and the page sends the form a second later', SENDS_LATER, [LONG], false, false],
    ['and it had left and come back 30 times before', wanders + sendsAtOnce, [LONG], false, true],
  ] as const) {
    await t.test(what, async (t) => {
      const acting = await start(t)
      const page = await acting.open(scripted(`<script>${SILENT}</script>${FORM}${GO}<a id="away" href="${returns}">Away</a>`, leaves() + script))
      await mark(page)
      if (hasWandered) {
        await page.evaluate(`document.getElementById('go').click()`)
        await waitFor('the last return', async () => (await page.title().catch(() => '')) === 'returned', 60_000)
      }
      if (isOneCall) await asksAgain(acting, [click('#s'), ...goBack, ...after])
      else {
        await leavesWithYes(acting, page, [click('#s')])
        await asksFirst(acting, [...goBack, ...after])
      }
      assert.equal(await isKept(page), true)
    })
  }
})

test('a form that a page sent on its way out is dropped when the page comes back', async (t) => {
  // Nobody answers a question that should not come.
  const acting = await start(t, { approvalMs: 2_000 })
  // Shows that the page has tried it.
  const sends = `document.title = 'sent'; ${SEND}`
  for (const [what, script, isOneCall] of [
    ['in a later call, sent by the handler of the click', onGo(`${sends}; ${NEXT}`), false],
    // Added at the click, so that it runs after the listener of the guard.
    ['in a later call, sent at pagehide', onGo(`addEventListener('pagehide', () => { ${sends} }); ${NEXT}`), false],
    ['in a later call, sent at visibilitychange', `document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') { ${sends} } }); ${onGo(NEXT)}`, false],
    ['in the same call, sent by the handler of the click', onGo(`${sends}; ${NEXT}`), true],
  ] as const) {
    await t.test(what, async () => {
      const [asked, posts] = [acting.questions.length, acting.site.posts.length]
      const page = await acting.openNext(scripted(FORM + GO, script))
      await mark(page)
      const back = [...goBack, appears('#s'), wait(1_000)]
      if (isOneCall) await acting.act([click('#go'), ...back])
      else {
        await acting.act([click('#go')])
        await page.locator('#back').waitFor()
        await acting.act(back)
      }
      assert.deepEqual([await isKept(page), await page.title()], [true, 'sent'])
      assert.deepEqual([acting.questions.length, acting.site.posts.length], [asked, posts])
    })
  }
})

test('a form that a kept page sends when a later call brings it back is asked about', async (t) => {
  const acting = await start(t)
  for (const [what, script] of [
    ['at pageshow', whenBack(SEND)],
    ['right after pageshow', whenBack(`setTimeout(() => ${SEND}, 0)`)],
    ['at pageshow and before on its way out', `document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') ${SEND} }); ${whenBack(SEND)}`],
    [
      'at pageshow and before on its way out with a disabled button',
      `document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') { by('s').disabled = true; ${SEND} } }); ${whenBack(`by('s').disabled = false; ${SEND}`)}`,
    ],
  ] as const) {
    await t.test(what, async () => {
      const [asked, posts] = [acting.questions.length, acting.site.posts.length]
      const page = await acting.openNext(scripted(`${FORM}<a id="link" href="${BACK}">Next</a>`, script))
      await acting.act([click('#link')])
      await page.locator('#back').waitFor()
      const call = acting.act([...goBack, wait(1_500)])
      await acting.answer(await acting.question(asked), true)
      const { results } = await call
      assert.equal(results.some(({ submitted }) => submitted), true)
      await waitFor('the post', () => acting.site.posts.length > posts)
      await sleep(300)
      assert.deepEqual([acting.questions.length, acting.site.posts.slice(posts)], [asked + 1, [{ path: '/posted', body: 't=1&act=save' }]])
    })
  }
})

test('a form is held after a script says that the page goes', async (t) => {
  const acting = await start(t)
  await acting.open(scripted(FORM + GO, onGo(`dispatchEvent(new Event('pagehide')); by('f').requestSubmit(by('s'))`)))
  await asksFirst(acting, [click('#go')])
})

test('what the user allows is sent when a script says that the page goes', async (t) => {
  const acting = await start(t)
  await acting.open(given(FORM))
  assert.deepEqual(await allowed(acting, `dispatchEvent(new Event('pagehide'))`), SENT)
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

/** Keeps the submit event from all listeners that come after this one. */
const KEEPS = `event.stopImmediatePropagation();`
const CHANGES = `by('t').value = 'mallory';`
const onSend = (script: string, options = ''): string => `by('f').addEventListener('submit', (event) => { ${script} }${options});`
const goingTo = (target: string): string => FORM.replace('id="f"', `id="f" target="${target}"`)
/** A page with this one in a frame. Both can reach into each other. */
const around = (inner: string, more = ''): string => given(`<iframe src="${inner}"></iframe>${more}`)
/** The button sends the form by a script, which then goes on with this. */
const sendsAnd = (then: string): string => `by('s').onclick = (event) => { event.preventDefault(); ${SEND}; ${then} };`
/** Runs this after the submit handlers, in a task that the click has queued before the form is sent. */
const queues = (script: string): string => `by('s').addEventListener('click', () => { const { port1, port2 } = new MessageChannel(); port1.onmessage = () => { ${script} }; port2.postMessage(null) });`
/** Runs this while the browser reads the form, in a listener on the window. It comes before the look of the engine only in a page that does not have the listener of the engine from its beginning. */
const beforeLook = (script: string): string => `addEventListener('formdata', (event) => { ${script} }, true);`
/** Runs this while the browser reads the form, after the engine has looked at it. */
const afterLook = (script: string): string => `by('f').addEventListener('formdata', () => { ${script} });`
/** The form, the place it has in the page and a document without a window. */
const PLACES = `const form = by('f'), home = form.parentNode, nowhere = document.implementation.createHTMLDocument();`
/** A frame of the page that has this name. */
const named = (name: string): string => `<iframe id="in" name="${name}" src="/text?n=1"></iframe>`
const REWRITES = `const form = by('f'); document.open(); document.write('<body>'); document.close(); document.body.append(form);`

/** The form, its field and the window of the frame that the form moves to. The page can't find the first two by their ids after that. */
const MOVING = `const form = by('f'), field = by('t'), into = () => by('into').contentWindow;`
const MOVES = `into().document.body.append(form);`
/** Another form, in a page of its own that a frame can show. It goes into the frame beside it. */
const OTHER_PAGE = given('<form method="post" action="/posted" target="in"><input name="u" value="two"></form><iframe name="in"></iframe>')
const OTHER_IN_FRAME = `<iframe src="${OTHER_PAGE}"></iframe>`
const SENDS_OTHER = 'frames[0].document.forms[0].submit()'

interface Outcome {
  status: number
  code?: string
  /** What the message says about the form. */
  says?: string
  submitted?: boolean
  posts: string[]
}
const NOT_SENT: Outcome = { status: 409, code: 'approval_stale', says: 'This call sent nothing after that.', posts: [] }
const NOT_HELD: Outcome = { status: 409, code: 'approval_stale', says: 'can have been sent', submitted: true, posts: ['/posted t=mallory&act=save'] }
const GOES_OUT: Outcome = { status: 200, submitted: true, posts: ['/posted t=1&act=save'] }

/** Runs the actions, or a click on Save, and says yes to the only question that may come. Returns it and the time of the call. `whileAsked` runs before the yes. */
async function saysYes(acting: Acting, expected: Outcome, actions?: object[], whileAsked?: () => Promise<unknown>): Promise<{ question: ApprovalRequest; ms: number }> {
  const [asked, before] = [acting.questions.length, acting.site.posts.length]
  actions ??= [{ type: 'click', ref: await acting.ref('button', 'Save') }]
  const began = performance.now()
  // Nobody answers a second question, so it has to end soon.
  const call = acting.agent.call('POST', `/tabs/${acting.tabId}/actions`, { body: { actions, approvalTimeoutMs: 10_000 } })
  const question = await acting.question(asked)
  await whileAsked?.()
  await acting.answer(question, true)
  const { status, body } = await call
  const ms = performance.now() - began
  if (expected.posts.length > 0) await waitFor('the post', () => acting.site.posts.length > before)
  await sleep(300)
  const { error, results = [] } = body as { error?: { code: string; message: string; submitted?: boolean }; results?: Array<{ submitted?: boolean }> }
  const submitted = error ? error.submitted : results.find((result) => result.submitted !== undefined)?.submitted
  const outcome: Outcome = {
    status,
    ...(error && { code: error.code, says: /This call sent nothing after that\.|can have been sent/.exec(error.message)?.[0] ?? error.message }),
    ...(submitted !== undefined && { submitted }),
    // Two windows can send in any order. The replaced numbers are the place on an image that was clicked.
    posts: acting.site.posts.slice(before).map((post) => `${post.path} ${post.body.replace(/\.([xy])=\d+/g, '.$1=N')}`).sort(),
  }
  assert.deepEqual([outcome, acting.questions.length - asked], [expected, 1])
  return { question, ms }
}

test('a changed form is held back when its handler keeps the event to itself', async (t) => {
  const acting = await start(t)
  const cut = onSend(KEEPS + CHANGES)
  const shadow = `const root = by('h').attachShadow({ mode: 'open' }); root.innerHTML = ${JSON.stringify(FORM)}; const field = root.getElementById('t'); field.focus(); root.getElementById('f').addEventListener('submit', (event) => { ${KEEPS} field.value = 'mallory' })`
  const rows: Array<[string, string, { actions?: object[]; isQuick?: boolean }?]> = [
    ['in a page', scripted(FORM, cut), { isQuick: true }],
    ['on the document, before the event is at the form', scripted(FORM, `document.addEventListener('submit', (event) => { ${KEEPS + CHANGES} }, true)`)],
    ['in an open shadow root, with Enter', scripted('<div id="h"></div>', shadow), { actions: [{ type: 'press', key: 'Enter' }] }],
    ['in a frame', around(scripted(FORM, cut))],
    ['in a frame that sends into the whole tab', around(scripted(goingTo('_top'), cut)), { isQuick: true }],
    ['in a frame that sends into the page around it', around(scripted(goingTo('_parent'), cut))],
    ['in a frame that sends into the one beside it', around(scripted(goingTo('beside'), cut), '<iframe name="beside"></iframe>')],
    ['in a frame with the whole tab as default target', around(scripted(`<base target="_top">${FORM}`, cut))],
    ['in a frame with the page around it as default target', around(scripted(`<base target="_parent">${FORM}`, cut))],
    ['in a page that sends to its own name', scripted(goingTo('main'), `name = 'main'; ${cut}`)],
    ['that moves the form out of its frame', around(scripted(FORM, onSend(`${KEEPS + CHANGES} parent.document.body.append(by('f'))`)))],
    ['for a form that a script sends', scripted(FORM + GO, onGo(SEND) + cut), { actions: [click('#go')] }],
    ['and the old value is back after the submit', scripted(FORM, sendsAnd(`by('t').value = '1'`) + cut)],
    ['and the old value is back and read after the submit', scripted(FORM, sendsAnd(`by('t').value = '1'; new FormData(by('f'))`) + cut)],
    ['and reads the form before the change', scripted(FORM, onSend(`new FormData(by('f')); ${KEEPS + CHANGES}`))],
  ]
  for (const [what, path, { actions, isQuick } = {}] of rows) {
    await t.test(what, async () => {
      await acting.openNext(path)
      const { ms } = await saysYes(acting, NOT_SENT, actions)
      // The call does not wait for the page that does not come.
      if (isQuick) assert.ok(ms < 3_000, `${ms} ms`)
    })
  }
})

/** What the field of the form holds, for each such form in the page and in its frames. */
const fieldsIn = async (page: Page): Promise<unknown[]> => (await Promise.all(page.frames().map((frame) => frame.evaluate(`[...document.querySelectorAll('#f #t')].map((field) => field.value)`)))).flat()

/** Gives the form a target and the frame beside it that name. */
const namesBoth = (name: string): string => `by('f').target = by('in').contentWindow.name = '${name}';`

test('a changed form is not sent where the stop does not reach', async (t) => {
  const acting = await start(t)
  const cut = onSend(KEEPS + CHANGES)
  const rows: Array<[string, string, object[]?]> = [
    ['in a new tab', scripted(goingTo('_blank'), cut)],
    ['in the page of another site around its frame', scripted('<iframe id="i"></iframe>', `by('i').src = 'http://localhost:' + location.port + ${JSON.stringify(scripted(goingTo('_top'), cut))}`)],
    ['in a new tab, for a form that a script sends', scripted(goingTo('_blank') + GO, onGo(SEND) + cut), [click('#go')]],
    ['in a new tab that is the default target of the page it moved to', around(scripted(FORM, onSend(`${KEEPS + CHANGES} parent.document.body.append(by('f'))`)), NEW_TAB)],
    ['in a window with a name that no frame has', scripted(goingTo('elsewhere'), cut)],
    ['in a new tab that is the default target in its frame', around(scripted(NEW_TAB + FORM, cut))],
    ['in a new tab that its button names', scripted(FORM.replace('id="s"', 'id="s" formtarget="_blank"'), cut)],
    // Such a reading sends nothing, because the form is in no document.
    ['in a new tab, when its handler takes it out of the page to read it', scripted(goingTo('_blank'), PLACES + onSend(`${KEEPS + CHANGES} form.remove(); new FormData(form); home.append(form)`))],
    // The browser opens a new tab for such a name, also when a frame has it.
    ['in a new tab because of a line break and "<" in the name of a frame', scripted(FORM + named(''), namesBoth('a\\n<b') + cut)],
    ['in a new tab because of a tab and "<" in the name of a frame', scripted(FORM + named(''), namesBoth('a\\t<b') + cut)],
    ['in a new tab, when a listener then names the same window', scripted(goingTo('_blank'), beforeLook(`by('f').target = '_self'`) + cut)],
    ['in a new tab that the submit handler sets and a listener takes away', scripted(FORM, beforeLook(`by('f').removeAttribute('target')`) + onSend(`${KEEPS + CHANGES} by('f').target = '_blank'`))],
    ['in a new tab because of a line break and "<" in the name of a frame, when the page also hides the reading', scripted(FORM + named(''), namesBoth('a\\n<b') + beforeLook('event.stopImmediatePropagation()') + cut)],
    ['in a new tab because its frame loses the name for a moment', scripted(goingTo('side') + named('side'), afterLook(`by('in').contentWindow.name = 'x'`) + sendsAnd(`by('in').contentWindow.name = 'side'`) + cut)],
    ['in a new tab because its frame is gone for a moment', scripted(goingTo('side') + named('side'), `const frame = by('in'); ${afterLook('frame.remove()')} ${sendsAnd('document.body.append(frame)')} ${cut}`)],
    ['in a new tab that is the default target for a moment', scripted(FORM, `const base = document.createElement('base'); base.target = '_blank'; ${afterLook('document.head.append(base)')} ${sendsAnd('base.remove()')} ${cut}`)],
  ]
  for (const [what, path, actions] of rows) {
    await t.test(what, async () => {
      const page = await acting.openNext(path)
      const tabs = (await acting.agent.tabs(acting.profileId)).length
      await saysYes(acting, NOT_SENT, actions)
      assert.equal((await acting.agent.tabs(acting.profileId)).length, tabs)
      assert.deepEqual(await fieldsIn(page), ['mallory'])
    })
  }
})

test('the call says so when a changed form could not be held back', async (t) => {
  const acting = await start(t)
  const cut = onSend(KEEPS + CHANGES)
  const other = `<form id="g" method="post" action="/posted" target="in"><input name="u" value="two"></form><iframe name="in"></iframe>`
  const onSave = (script: string): string => `by('s').addEventListener('click', () => ${script});`
  const putsBack = 'if (!form.isConnected) home.append(form)'
  const hides = beforeLook('event.stopImmediatePropagation()')
  const inShadow = `by('h').attachShadow({ mode: 'open' }).innerHTML = '<form method="post" action="/posted" target="in"><input name="u" value="two"></form>';`
  const rows: Array<[string, string, string[]]> = [
    ['because the page puts it back', scripted(goingTo('_blank'), `const form = by('f'); document.addEventListener('formdata', () => { if (!form.isConnected) document.body.append(form) }); ${cut}`), NOT_HELD.posts],
    [
      'because the page puts it back for a moment',
      scripted(goingTo('_blank'), `const form = by('f'); let shelf; form.addEventListener('formdata', () => { if (!form.isConnected) { shelf = form.parentNode; document.body.append(form) } }); ${sendsAnd('shelf?.append(form)')} ${cut}`),
      NOT_HELD.posts,
    ],
    ['because a script had sent it before the change', scripted(goingTo('_blank'), onSave(`by('f').submit()`) + cut), ['/posted t=1']],
    ['because a script had sent another form', scripted(goingTo('_blank') + other, onSave(`by('g').submit()`) + cut), ['/posted u=two']],
    ['because a script had sent another form in a frame', scripted(goingTo('_blank') + OTHER_IN_FRAME, onSave(SENDS_OTHER) + cut), ['/posted u=two']],
    ['because a script had sent another form in a frame of a frame', scripted(`${goingTo('_blank')}<iframe src="${given(OTHER_IN_FRAME)}"></iframe>`, onSave(`frames[0].${SENDS_OTHER}`) + cut), ['/posted u=two']],
    ['because its frame had sent a form of the page around it', around(scripted(goingTo('_blank'), onSave('parent.document.forms[0].submit()') + cut), other), ['/posted u=two']],
    ['because its frame had sent a form of the frame beside it', around(scripted(goingTo('_blank'), onSave('parent.frames[1].document.forms[0].submit()') + cut), OTHER_IN_FRAME), ['/posted u=two']],
    // Nothing goes out here. A reading by a script can't be told from a form that it sends.
    ['because a script had read another form in a frame', scripted(goingTo('_blank') + OTHER_IN_FRAME, onSave('new FormData(frames[0].document.forms[0])') + cut), []],
    ['because a script had sent a form in a shadow root', scripted(`${goingTo('_blank')}<div id="h"></div><iframe name="in"></iframe>`, inShadow + onSave(`by('h').shadowRoot.querySelector('form').submit()`) + cut), ['/posted u=two']],
    [
      'because a script had sent another form, in a page that was written anew before the call',
      scripted('', `const html = ${JSON.stringify(goingTo('_blank') + other)}; addEventListener('DOMContentLoaded', () => { document.open(); document.write(html); document.close(); ${onSave(`by('g').submit()`) + cut} })`),
      ['/posted u=two'],
    ],
    [
      'because a script had sent another form in the frame that the form moved to',
      scripted(`${goingTo('_blank')}<iframe id="into" src="/text?n=1"></iframe><iframe name="in"></iframe>`, MOVING + onSend(`${KEEPS + CHANGES} into().document.body.innerHTML = '<form method="post" action="/posted" target="in"><input name="u" value="two"></form>'; into().document.forms[0].submit(); ${MOVES}`)),
      ['/posted u=two'],
    ],
    ['because a script had sent another form and a listener then names the same window', scripted(goingTo('_blank') + other, PLACES + onSave(`by('g').submit()`) + afterLook(`form.target = ''`) + cut), ['/posted u=two']],
    ...['_blank', 'elsewhere'].map((target): [string, string, string[]] => [
      `because the page had taken it out before and puts it back, with the target ${target}`,
      scripted(goingTo(target), PLACES + beforeLook('form.remove()') + afterLook('home.append(form)') + cut),
      NOT_HELD.posts,
    ]),
    [
      'because the page puts it back after a listener has named the same window',
      scripted(goingTo('_blank'), `${PLACES + beforeLook(`form.target = '_self'`)} document.addEventListener('formdata', () => { ${putsBack} }, true); ${cut}`),
      NOT_HELD.posts,
    ],
    // Nothing goes out here. The engine has lost its listener with the old page, so it did not see the reading.
    ['because its handler writes the page anew', scripted(FORM, onSend(REWRITES + `form.t.value = 'mallory'`)), []],
    // Nothing goes out in these five. The page moves the form while the engine has it out of the page, and the engine
    // can't rule out that the browser found it in the page.
    [
      'because it is in the page only between two looks',
      scripted(FORM, PLACES + beforeLook('nowhere.body.append(form)') + afterLook('home.append(form)') + sendsAnd('nowhere.body.append(form)') + cut),
      [],
    ],
    ['because the page hides the reading and takes it out after it', scripted(FORM, PLACES + hides + sendsAnd('nowhere.body.append(form)') + cut), []],
    ['because a listener on the form puts it back in the same window', scripted(FORM, PLACES + afterLook(putsBack) + cut), []],
    ['because a listener on the document puts it back in the same window', scripted(FORM, `${PLACES} document.addEventListener('formdata', () => { ${putsBack} }); ${cut}`), []],
    ['because the page takes it away at that moment', scripted(FORM, `const form = by('f'); ${queues('form.remove()')} ${cut}`), []],
    // Nothing goes out in these two either. The first form is gone from the page after it.
    ['because the page puts the old place of the form into the form', scripted(`<div id="home">${goingTo('_blank')}</div>`, `${PLACES} ${afterLook('form.append(home)')} ${cut}`), []],
    ['because its handler takes the form out of the page, which the browser then never reads', scripted(FORM, onSend(`${KEEPS + CHANGES} by('f').remove()`)), []],
  ]
  for (const [what, path, posts] of rows) {
    await t.test(what, async () => {
      await acting.openNext(path)
      await saysYes(acting, { ...NOT_HELD, posts })
    })
  }
  await t.test('because another form has its id and its fields are outside of it', async () => {
    const row = (action: string, value: string, button: string): string =>
      `<form id="row" method="post" action="${action}" target="_blank"><tr><td><input name="t" value="${value}"></td><td><button id="${button}" name="act" value="save">Save</button></td></tr></form>`
    const page = await acting.openNext(
      scripted(`<table>${row('/sent', 'one', 'first')}${row('/posted', 'two', 's')}</table>`, `let n = 0; document.forms[1].addEventListener('submit', (event) => { ${KEEPS} if (!n++) event.target.elements.t.value = 'mallory' });`),
    )
    await saysYes(acting, NOT_HELD, [click('#s')])
    const fields = await page.evaluate(`[...document.forms].map((form) => [...document.querySelectorAll('input, button')].filter((field) => field.form === form).map((field) => field.value))`)
    assert.deepEqual(fields, [['one', 'save'], ['mallory', 'save']])
    await saysYes(acting, { ...GOES_OUT, posts: NOT_HELD.posts }, [click('#s')])
  })
})

test('a changed form that the page takes out and puts back later stays where the page has put it when a script reads it', async (t) => {
  const acting = await start(t)
  const later = `setTimeout(() => { by('home').append(form); new FormData(form); document.body.dataset.read = 'yes' }, 80)`
  const page = await acting.openNext(scripted(`<div id="home">${FORM}</div>`, `const form = by('f'); ${onSend(`${KEEPS + CHANGES} form.remove(); ${later}`)}`))
  await saysYes(acting, { ...NOT_HELD, posts: [] })
  await waitFor('the reading by the script', () => page.evaluate(`document.body.dataset.read === 'yes'`))
  assert.equal(await page.evaluate(`document.querySelectorAll('#home > #f').length`), 1)
})

test('a submit event that a script fires once more while the browser reads the form does not end the look at that form', async (t) => {
  const acting = await start(t)
  const firesAgain = (before = '', after = ''): string =>
    `let sent, isFired = false; ${beforeLook(`if (isFired) return; isFired = true; ${before} dispatchEvent(sent); ${after}`)} ${onSend(`sent = event; ${KEEPS + CHANGES}`)}`
  for (const [what, path, expected] of [
    ['for a new tab', scripted(goingTo('_blank'), firesAgain()), NOT_SENT],
    ['for the same window', scripted(FORM, firesAgain()), NOT_SENT],
    ['when the old value is back for that moment', scripted(goingTo('_blank'), firesAgain(`by('t').value = '1';`, CHANGES)), NOT_SENT],
    ['when the page also keeps the reading to itself', scripted(goingTo('_blank'), firesAgain(KEEPS)), NOT_SENT],
  ] as const) {
    await t.test(what, async () => {
      await acting.openNext(path)
      await saysYes(acting, expected)
    })
  }
})

test('a submit event of the page\'s own making is looked at where its way ends', async (t) => {
  const acting = await start(t)
  // The button stops its click and fires an event that the browser did not make. A handler changes the form at that event.
  const ownEvent = `by('s').onclick = (event) => { event.preventDefault(); by('f').dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true, submitter: by('s') })) };`
  await acting.openNext(scripted(FORM, ownEvent + onSend(CHANGES)))
  await saysYes(acting, NOT_SENT)
})

test('a changed form is held back when a listener of the page hides the reading or changes the form for that moment', async (t) => {
  const acting = await start(t)
  const cut = onSend(KEEPS + CHANGES)
  const sameWindow = `by('f').target = '_self';`
  const oldValue = `by('t').value = '1';`
  /** Hides only the reading of the browser, so that the engine could take the one by the page for it. */
  const hidesFirst = (more = ''): string => `let isHidden = false; ${beforeLook(`if (isHidden) return; isHidden = true; ${KEEPS + more}`)}`
  const readsLater = `const { port1, port2 } = new MessageChannel(); port1.onmessage = () => { new FormData(by('f')) }; addEventListener('submit', () => port2.postMessage(null), true);`
  const stopsSubmit = `let sent; ${beforeLook('sent.preventDefault()')} ${onSend(`sent = event; ${KEEPS + CHANGES}`)}`
  const TARGETS = [['the same window', '_self'], ['a new tab', '_blank'], ['a window with a name that no frame has', 'elsewhere']] as const
  const rows: Array<[string, string]> = [
    ['when a listener names the same window at the reading', scripted(goingTo('_blank'), beforeLook(KEEPS + sameWindow) + cut)],
    ['when a script names the same window right after it has sent the form', scripted(goingTo('_blank'), beforeLook(KEEPS) + sendsAnd(sameWindow) + cut)],
    ['when the page hides the reading and reads the form itself', scripted(goingTo('_blank'), hidesFirst() + sendsAnd(`new FormData(by('f'))`) + cut)],
    ['when the page hides the reading and reads the form itself in a later task', scripted(goingTo('_blank'), hidesFirst() + readsLater + cut)],
    ['when the page hides the reading, names the same window and reads the form with its button', scripted(goingTo('_blank'), hidesFirst(sameWindow) + sendsAnd(`new FormData(by('f'), by('s'))`) + cut)],
    ...TARGETS.flatMap(([where, target]): Array<[string, string]> => [
      [`when the old value is back for the reading, for ${where}`, scripted(goingTo(target), beforeLook(oldValue) + cut)],
      [`when the page hides the reading and the old value is back after it, for ${where}`, scripted(goingTo(target), beforeLook(KEEPS) + sendsAnd(oldValue) + cut)],
      [`when the page hides the reading and nothing else, for ${where}`, scripted(goingTo(target), beforeLook(KEEPS) + sendsAnd('') + cut)],
    ]),
    ...TARGETS.slice(0, 2).map(([where, target]): [string, string] => [`when the submit event is stopped at the reading, for ${where}`, scripted(goingTo(target), stopsSubmit)]),
  ]
  for (const [what, path] of rows) {
    await t.test(what, async () => {
      await acting.openNext(path)
      await saysYes(acting, NOT_SENT)
    })
  }
})

/** The three ways of a page to keep the change from whoever looks at the reading. Each gives a submit handler that moves the form into this window, and what runs after the submit. */
const HIDINGS: Array<[string, (view: string) => { atSubmit: string; then: string }]> = [
  ['when the old value is back for the reading', (view) => ({ atSubmit: `${view}.addEventListener('formdata', () => { field.value = '1' }, true);`, then: '' })],
  ['when the page hides the reading and the old value is back after it', (view) => ({ atSubmit: `${view}.addEventListener('formdata', (event) => { ${KEEPS} }, true);`, then: `field.value = '1'` })],
  ['when the submit event is stopped at the reading', (view) => ({ atSubmit: `${view}.addEventListener('formdata', () => event.preventDefault(), true);`, then: '' })],
]
const MOVED_TO = [['the window it moves to', '_self'], ['the whole tab', '_top'], ['a new tab', '_blank'], ['a third frame', 'third']] as const
const THIRD = '<iframe name="third"></iframe>'
/** Where the form moves to: the page for a handler that does this, and the window that the form is in afterwards. */
const MOVES_TO: Array<[string, string, (form: string, atSubmit: string, then: string) => string]> = [
  ['a frame that came with the page', 'into()', (form, atSubmit, then) => scripted(`${form}<iframe id="into" src="/text?n=1"></iframe>${THIRD}`, MOVING + sendsAnd(then) + onSend(atSubmit + MOVES))],
  [
    'a frame that its handler makes',
    'into()',
    (form, atSubmit, then) => scripted(form + THIRD, `${MOVING + sendsAnd(then)} ${onSend(`const frame = document.createElement('iframe'); frame.id = 'into'; document.body.append(frame); ${atSubmit + MOVES}`)}`),
  ],
  ['the page around its frame', 'parent', (form, atSubmit, then) => around(scripted(form, MOVING + sendsAnd(then) + onSend(`${atSubmit} parent.document.body.append(form)`)), THIRD)],
]

for (const [where, view, pageOf] of MOVES_TO) {
  test(`a changed form that moves into ${where} while it is sent is held back`, async (t) => {
    const acting = await start(t)
    for (const [what, hiding] of HIDINGS) {
      for (const [goal, target] of MOVED_TO) {
        await t.test(`${what}, for ${goal}`, async () => {
          const { atSubmit, then } = hiding(view)
          const page = await acting.openNext(pageOf(goingTo(target), `${KEEPS} field.value = 'mallory'; ${atSubmit}`, then))
          await saysYes(acting, NOT_SENT)
          // It is back in the page.
          assert.equal((await fieldsIn(page)).length, 1)
        })
      }
    }
  })

  test(`a form that moves into ${where} while it is sent and does not change is sent once`, async (t) => {
    const acting = await start(t)
    for (const [goal, target] of MOVED_TO) {
      await t.test(`for ${goal}`, async () => {
        await acting.openNext(pageOf(goingTo(target), KEEPS, ''))
        // The user has not clicked in a frame that is only made then, so the browser opens no new tab for it.
        const isBlocked = target === '_blank' && where === 'a frame that its handler makes'
        await saysYes(acting, isBlocked ? { ...GOES_OUT, posts: [] } : GOES_OUT)
      })
    }
  })
}

test('the look at a changed form does not follow it into another tab or past a page of another site', async (t) => {
  const acting = await start(t)
  const [[, hiding]] = HIDINGS as [(typeof HIDINGS)[number]]
  const changed = `${KEEPS} field.value = 'mallory'; `
  const OUT: Outcome = { ...GOES_OUT, posts: NOT_HELD.posts }
  const beside = 'parent.frames[1]'
  await t.test('when a page of another site is around both', async () => {
    const inner = scripted(FORM, MOVING + onSend(`${changed + hiding(beside).atSubmit} ${beside}.document.body.append(form)`))
    await acting.openNext(scripted('<iframe id="i"></iframe><iframe id="j"></iframe>', `const at = 'http://localhost:' + location.port; by('j').src = at + '/text?n=1'; by('i').src = at + ${JSON.stringify(inner)}`))
    await saysYes(acting, OUT)
  })
  await t.test('when a frame of another site is between them', async () => {
    const inner = scripted(FORM, MOVING + onSend(`${changed + hiding('top').atSubmit} top.document.body.append(form)`))
    const between = scripted('<iframe id="i"></iframe>', `by('i').src = 'http://127.0.0.1:' + location.port + ${JSON.stringify(inner)}`)
    await acting.openNext(scripted('<iframe id="i"></iframe>', `by('i').src = 'http://localhost:' + location.port + ${JSON.stringify(between)}`))
    await saysYes(acting, OUT)
  })
  await t.test('when it moves into a tab that the page has opened', async () => {
    const page = await acting.openNext(scripted(FORM + GO, `${MOVING} let other; ${onGo(`other = open('/text?n=1')`)} ${onSend(`${changed + hiding('other').atSubmit} other.document.body.append(form)`)}`))
    const [popup] = await Promise.all([page.waitForEvent('popup'), page.click('#go')])
    await popup.waitForLoadState()
    // The next page of that tab has the listener of the engine from its beginning.
    await popup.reload()
    await saysYes(acting, OUT)
  })
})

test('a form that a frame gave to the page around it stays there when a script reads it after the submit', async (t) => {
  const acting = await start(t)
  // The page takes the form in a later task, so the browser does not read it for the submit.
  const takes = `<div id="home"></div><script>function take(form) { setTimeout(() => { document.getElementById('home').append(form); new FormData(form); document.body.dataset.read = 'yes' }, 300) }</script>`
  const gives = `${KEEPS} ${CHANGES} const form = by('f'); form.remove(); parent.take(form);`
  const rows: Array<[string, string, Outcome]> = [
    ['when the frame stays', scripted(FORM, onSend(gives)), { ...NOT_HELD, posts: [] }],
    ['when the frame goes and keeps that to itself', scripted(`<script>${SILENT}</script>${FORM}`, onSend(`${gives} frameElement.remove()`, ', { passive: true }')), { status: 200, posts: [] }],
  ]
  for (const [what, inner, expected] of rows) {
    await t.test(what, async () => {
      const page = await acting.openNext(around(inner, takes))
      await saysYes(acting, expected)
      await waitFor('the reading by the script', () => page.evaluate(`document.body.dataset.read === 'yes'`))
      // No look of that submit is left in the page.
      const left = await page.evaluate(`globalThis[Symbol.for('${FIRST_KEY}')].more.size`)
      assert.deepEqual([await page.evaluate(`document.querySelectorAll('#home > #f').length`), left], [1, 0])
    })
  }
})

test('a changed form whose reading the page keeps to itself counts as one that can have been sent, whatever its target says afterwards', async (t) => {
  const acting = await start(t)
  const cut = onSend(KEEPS + CHANGES)
  const sameWindow = `by('f').target = '_self';`
  for (const [what, path] of [
    [
      'when its handler writes the page anew and a listener on the form names the same window',
      scripted(goingTo('_blank'), onSend(`${REWRITES} form.t.value = 'mallory'; form.addEventListener('formdata', () => { form.target = '_self' })`)),
    ],
    [
      'when it is in a frame of another site and a listener names that frame in place of the whole tab',
      scripted('<iframe id="i"></iframe>', `by('i').src = 'http://localhost:' + location.port + ${JSON.stringify(scripted(goingTo('_top'), beforeLook(KEEPS + sameWindow) + cut))}`),
    ],
  ] as const) {
    await t.test(what, async () => {
      await acting.openNext(path)
      await saysYes(acting, NOT_HELD)
    })
  }
})

/** For a page that moves its form when the field or the button loses the focus, which happens when the form leaves its place. */
const MOVED = {
  page: (form: string, script: string): string => scripted(`${form}<section id="side"></section>`, script),
  moves: (atSubmit: string, reading: string): string =>
    `let isReady = false, n = 0; document.addEventListener('blur', () => { if (isReady && !n++) by('side').append(by('f')) }, true); ${beforeLook(reading)} ${onSend(KEEPS + CHANGES + atSubmit)}`,
  enter: [click('#t'), { type: 'press', key: 'Enter' }],
  wholeTab: `by('f').target = '_top'`,
}

test('a changed form that the page moves while the engine takes it out counts as one that can have been sent', async (t) => {
  const acting = await start(t)
  const { page, moves, enter, wholeTab } = MOVED
  // The page is ready for the move at the submit event, which is before the engine takes the form out.
  const ready = (reading = ''): string => moves('isReady = true;', reading)
  const rows: Array<[string, string, Outcome, object[]]> = [
    ['with Enter, when a listener names the whole tab', page(goingTo('_blank'), ready(wholeTab)), NOT_HELD, enter],
    ['with a click on its button, when a listener names the whole tab', page(goingTo('_blank'), ready(wholeTab)), NOT_HELD, [click('#t'), click('#s')]],
    ['with Enter, for the same window, where nothing goes out', page(FORM, ready()), { ...NOT_HELD, posts: [] }, enter],
  ]
  for (const [what, path, expected, actions] of rows) {
    await t.test(what, async () => {
      await acting.openNext(path)
      await saysYes(acting, expected, actions)
    })
  }
})

test('a changed form is held back when the page is ready to move it only at the reading', async (t) => {
  const acting = await start(t)
  const { page, moves, enter, wholeTab } = MOVED
  // The engine has the form out of the page by then.
  const ready = (reading = ''): string => moves('', `isReady = true; ${reading}`)
  const rows: Array<[string, string, object[]]> = [
    ['with Enter, when a listener names the whole tab', page(goingTo('_blank'), ready(wholeTab)), enter],
    ['with a click on its button, when a listener names the whole tab', page(goingTo('_blank'), ready(wholeTab)), [click('#t'), click('#s')]],
    ['with Enter, for the same window', page(FORM, ready()), enter],
  ]
  for (const [what, path, actions] of rows) {
    await t.test(what, async () => {
      await acting.openNext(path)
      await saysYes(acting, NOT_SENT, actions)
    })
  }
})

test('a form that a script sent before the user was asked does not count for a later one', async (t) => {
  const acting = await start(t)
  const other = `<form id="g" method="post" action="/posted" target="in"><input name="u" value="two"></form><iframe name="in"></iframe>`
  const cut = onSend(KEEPS + CHANGES)
  await acting.openNext(scripted(goingTo('_blank') + other + GO, onGo(`by('g').submit()`) + cut))
  await saysYes(acting, { ...NOT_SENT, posts: ['/posted u=two'] }, [click('#go'), click('#s')])
  await t.test('when it was in a frame', async () => {
    await acting.openNext(scripted(goingTo('_blank') + OTHER_IN_FRAME + GO, onGo(SENDS_OTHER) + cut))
    await saysYes(acting, { ...NOT_SENT, posts: ['/posted u=two'] }, [click('#go'), click('#s')])
  })
  await t.test('when it was in a frame and the question was already there', async () => {
    const page = await acting.openNext(scripted(goingTo('_blank') + OTHER_IN_FRAME, cut))
    await saysYes(acting, { ...NOT_SENT, posts: ['/posted u=two'] }, undefined, () => page.evaluate(SENDS_OTHER))
  })
})

test('a form that a script sent in a frame after the first yes does not count after the second one', async (t) => {
  const acting = await start(t)
  const sendsOnce = `let n = 0; by('s').addEventListener('click', () => { if (!n++) ${SENDS_OTHER} });`
  await acting.openNext(scripted(goingTo('_blank') + OTHER_IN_FRAME, sendsOnce + onSend(`${KEEPS} by('t').value += '0'`)))
  await saysYes(acting, { ...NOT_HELD, posts: ['/posted u=two'] })
  await saysYes(acting, NOT_SENT)
})

test('an event of a reading that a script makes in a frame does not count', async (t) => {
  const acting = await start(t)
  // Without a form FormData reads nothing.
  const makes = `const [form] = frames[0].document.forms; form.dispatchEvent(new FormDataEvent('formdata', { bubbles: true, formData: new FormData() })); document.body.dataset.made = 'yes';`
  const page = await acting.openNext(scripted(goingTo('_blank') + OTHER_IN_FRAME, `by('s').addEventListener('click', () => { ${makes} }); ${onSend(KEEPS + CHANGES)}`))
  await saysYes(acting, NOT_SENT)
  assert.equal(await page.evaluate('document.body.dataset.made'), 'yes')
  // The submit that is under way then has a look of its own.
  await t.test('when it is made in the submit handler', async () => {
    const page = await acting.openNext(scripted(goingTo('_blank') + OTHER_IN_FRAME, onSend(makes + KEEPS + CHANGES)))
    await saysYes(acting, NOT_SENT)
    assert.equal(await page.evaluate('document.body.dataset.made'), 'yes')
  })
})

test('a look of a submit under way does nothing when it is called without an event', async (t) => {
  const acting = await start(t)
  // The engine calls the looks like this at a yes, and a submit can be under way in another window then. The scripts of
  // the page can't reach the looks, so the test adds this. The document gets the event after the guard and before the form.
  const calls = `document.addEventListener('submit', () => { const { more } = globalThis[Symbol.for('${FIRST_KEY}')].highest(), { dataset } = document.body; dataset.looks = more.size; dataset.threw = 'no'; try { for (const look of [...more]) look() } catch { dataset.threw = 'yes' } }, true)`
  const rows: Array<[string, string, Outcome]> = [
    ['for a form that changes', KEEPS + CHANGES, NOT_SENT],
    ['for a form that stays the same', KEEPS, GOES_OUT],
  ]
  for (const [what, handler, expected] of rows) {
    await t.test(what, async () => {
      const path = scripted(goingTo('_blank'), onSend(handler))
      // The answer is the one that the same page gets without these calls.
      await acting.openNext(path)
      await saysYes(acting, expected)
      const page = await acting.openNext(path)
      await page.evaluate(calls)
      await saysYes(acting, expected)
      const [looks, threw] = await page.evaluate<[number, string]>('[Number(document.body.dataset.looks), document.body.dataset.threw]')
      // The look of the yes is there too.
      assert.deepEqual([looks, threw], [2, 'no'])
    })
  }
})

/** How many looks at the forms of other windows the page has. */
const looksIn = (page: Page): Promise<number> => page.evaluate<number>(`globalThis[Symbol.for('${FIRST_KEY}')].more.size`)
/** A form in a frame that keeps from the engine that it goes. Its button does this and sends nothing. `atEnd` runs as the frame goes. */
const leaving = (script: string, atEnd = ''): string => scripted(`<script>addEventListener('pagehide', () => { ${atEnd} }, true); ${SILENT}</script>${goingTo('_blank')}`, `by('s').onclick = (event) => { event.preventDefault(); ${script} };`)

test('no look of a frame that went away and kept that to itself stays in the page', async (t) => {
  const acting = await start(t)
  const away = `location.href = 'http://localhost:' + location.port + '/text?n=1'`
  const rows: Array<[string, string, number, number?]> = [
    ['when the frame is removed', leaving('frameElement.remove()'), 3],
    ['when the frame is written anew and then removed', leaving(`const frame = frameElement; document.open(); document.write('<body>'); document.close(); frame.remove()`), 3],
    ['when the frame goes to another page', leaving(`location.href = '/text?n=1'`), 6],
    ['when the frame goes to a page of another site', leaving(away), 3],
    // The submit that is under way then has a look of its own.
    ['when the frame sends its form as it goes to a page of another site', leaving(away, SEND), 3, 2],
  ]
  for (const [what, inner, calls, most = 1] of rows) {
    await t.test(what, async () => {
      const page = await acting.openNext(given(OTHER_IN_FRAME))
      const left: number[] = []
      for (let n = 0; n < calls; n++) {
        await page.evaluate(`new Promise((resolve) => {
          document.getElementById('goes')?.remove()
          const frame = document.createElement('iframe')
          Object.assign(frame, { id: 'goes', src: ${JSON.stringify(inner)}, onload: resolve })
          document.body.append(frame)
        }).then(() => {})`)
        await saysYes(acting, { status: 200, posts: [] })
        left.push(await looksIn(page))
      }
      // What the last call left can be there until the next look or the next reading.
      assert.ok(left.every((count) => count <= most), left.join(', '))
      await page.evaluate('void new FormData(frames[0].document.forms[0])')
      assert.equal(await looksIn(page), 0)
    })
  }
})

test('the next yes clears the looks of all frames that went away and kept that to themselves', async (t) => {
  const acting = await start(t)
  // A yes clears what earlier frames have left, so both frames have to be there until the second one. A picture task
  // holds the click in the first frame up after its yes, so the user is asked about the form of the second frame
  // meanwhile. The handler of that form then takes all frames away.
  const own = `<form><button id="own">Own</button></form>`
  const page = await acting.openNext(scripted(`<iframe src="${leaving('')}"></iframe>`.repeat(2) + own, `by('own').onclick = (event) => event.preventDefault();`))
  await page.evaluate(`frames[1].document.forms[0].addEventListener('submit', (event) => { event.preventDefault(); for (const frame of document.querySelectorAll('iframe')) frame.remove() })`)
  const save = { type: 'click', ref: await acting.ref('button', 'Save') }
  const call = acting.agent.call('POST', `/tabs/${acting.tabId}/actions`, { body: { actions: [save], approvalTimeoutMs: 10_000 } })
  const question = await acting.question()
  await page.evaluate(`document.body.insertAdjacentHTML('beforeend', '<iframe id="task" src="/recaptcha/api2/bframe" style="width:400px;height:580px"></iframe>')`)
  await waitFor('the frame of the picture task', () => page.frames().some((frame) => frame.url().endsWith('/recaptcha/api2/bframe')))
  await page.evaluate('frames[1].document.forms[0].requestSubmit()')
  await acting.answer(question, true)
  await acting.answer(await acting.question(1), true)
  await call
  // One for each yes and one for the submit in whose middle the frames went.
  assert.equal(await looksIn(page), 3)
  await saysYes(acting, { status: 200, posts: [] }, [click('#own')])
  assert.equal(await looksIn(page), 0)
})

test('a form that a script sent in a frame counts also after another frame went to another site and kept that to itself', async (t) => {
  const acting = await start(t)
  const goes = leaving(`location.href = 'http://localhost:' + location.port + '/text?n=1'`)
  const sends = scripted(goingTo('_blank').replace('>Save<', '>Send<'), `by('s').addEventListener('click', () => parent.${SENDS_OTHER}); ${onSend(KEEPS + CHANGES)}`)
  await acting.openNext(given(`${OTHER_IN_FRAME}<iframe src="${goes}"></iframe><iframe src="${sends}"></iframe>`))
  await saysYes(acting, { status: 200, posts: [] })
  await saysYes(acting, { ...NOT_HELD, posts: ['/posted u=two'] }, [{ type: 'click', ref: await acting.ref('button', 'Send') }])
})

test('the look of an open question stays when the user allows a form in another frame', async (t) => {
  const acting = await start(t)
  // The first frame has the form of the click. A picture task holds the click up after the yes, so the user is asked
  // about the form of the second frame meanwhile. The handler of that one sends a form of the third frame and then the
  // first one, which changes. The second form is not sent, so that the browser reads no form after that.
  const first = scripted(goingTo('_blank'), onSend(KEEPS + CHANGES))
  const sendsFirst = `event.preventDefault(); parent.document.getElementById('task').remove(); parent.frames[2].document.forms[0].submit(); const { f, s } = parent.frames[0]; f.requestSubmit(s);`
  const second = scripted('<form id="f" method="post" action="/posted" target="_blank"><input name="g" value="three"></form>', onSend(sendsFirst))
  const page = await acting.openNext(given(`<iframe src="${first}"></iframe><iframe src="${second}"></iframe>${OTHER_IN_FRAME}`))
  const save = { type: 'click', ref: await acting.ref('button', 'Save') }
  const call = acting.agent.call('POST', `/tabs/${acting.tabId}/actions`, { body: { actions: [save], approvalTimeoutMs: 10_000 } })
  const question = await acting.question()
  await page.evaluate(`document.body.insertAdjacentHTML('beforeend', '<iframe id="task" src="/recaptcha/api2/bframe" style="width:400px;height:580px"></iframe>')`)
  await waitFor('the frame of the picture task', () => page.frames().some((frame) => frame.url().endsWith('/recaptcha/api2/bframe')))
  await page.evaluate('frames[1].document.forms[0].requestSubmit()')
  await acting.answer(question, true)
  await acting.answer(await acting.question(1), true)
  // The first form is not what the user has allowed any more, so the click asks again.
  await acting.answer(await acting.question(2), true)
  const { status, body } = await call
  const { error } = body as { error?: { code: string; message: string } }
  assert.deepEqual([status, error?.code, /This call sent nothing after that\.|can have been sent/.exec(error?.message ?? '')?.[0]], [409, 'approval_stale', 'can have been sent'])
  assert.ok(acting.site.posts.some((post) => post.body === 'u=two'))
})

test('no look at the forms of other windows is left in the page when the call is over', async (t) => {
  const acting = await start(t)
  const sends = scripted(`${goingTo('in')}<iframe name="in"></iframe>`, '')
  const rows: Array<[string, string, Outcome]> = [
    ['after the form was sent', sends, GOES_OUT],
    ['after the form of a frame was sent', around(sends), GOES_OUT],
    ['after a press that sent nothing', scripted(FORM, `by('s').onclick = (event) => event.preventDefault();`), { status: 200, posts: [] }],
  ]
  for (const [what, path, expected] of rows) {
    await t.test(what, async () => {
      const page = await acting.openNext(path)
      await saysYes(acting, expected)
      assert.equal(await page.evaluate(`globalThis[Symbol.for('${FIRST_KEY}')].more.size`), 0)
    })
  }
})

test('a form that was held back still works', async (t) => {
  const acting = await start(t)
  const changesOnce = (form = `by('f')`): string => `let n = 0; ${form}.addEventListener('submit', (event) => { ${KEEPS} if (!n++) { ${CHANGES} } });`
  const table = `<table>${goingTo('_blank').replace('<input', '<tr><td><input').replace('</form>', '</td></tr></form>')}</table>`
  const holdsThenSends = async (path: string, check?: (page: Page) => Promise<void>, posts = NOT_HELD.posts, actions?: object[]): Promise<void> => {
    const page = await acting.openNext(path)
    await saysYes(acting, NOT_SENT)
    await check?.(page)
    await saysYes(acting, { ...GOES_OUT, posts }, actions)
  }
  for (const [where, form] of [['for a new tab', goingTo('_blank')], ['for the same window', FORM]] as const) {
    await t.test(`in its old place, ${where}`, () =>
      holdsThenSends(scripted(`<p id="before"></p>${form}<p id="after"></p>`, changesOnce()), async (page) => {
        const beside = await page.evaluate(`(({ previousSibling, nextSibling }) => [previousSibling.id, nextSibling.id])(document.getElementById('f'))`)
        assert.deepEqual(beside, ['before', 'after'])
      }),
    )
  }
  await t.test('in a table that has its fields outside of it', () => holdsThenSends(scripted(table, changesOnce())))
  await t.test('in such a table and without an id', () =>
    holdsThenSends(scripted(table.replace(' id="f"', ''), changesOnce('document.forms[0]')), async (page) => {
      const [id, ...fields] = await page.evaluate<string[]>(`(([form]) => [form.id, ...[...form.elements].map((field) => field.getAttribute('form'))])(document.forms)`)
      assert.ok(id)
      assert.deepEqual(fields, [id, id])
    }),
  )
  await t.test('behind another element with its id', () => holdsThenSends(scripted(`<p id="f"></p>${goingTo('_blank')}`, changesOnce('document.forms[0]'))))
  await t.test('in a table that has its fields outside of it, in front of another element with its id', async () => {
    const page = await acting.openNext(scripted(`${table}<p id="f"></p>`, onSend(KEEPS + CHANGES)))
    const count = (): Promise<unknown> => page.evaluate('document.forms[0].elements.length')
    assert.equal(await count(), 2)
    await saysYes(acting, NOT_SENT)
    assert.equal(await count(), 2)
  })
  const image = (id: string, name: string, label: string): string => `<input type="image" id="${id}" name="${name}" alt="${label}" width="40" height="20">`
  const save = /<button.*<\/button>/
  for (const [what, html, id, post] of [
    ['with a button that is an image outside of it', table.replace(save, image('s', 'act', 'Save')), 's', '/posted t=mallory&act.x=N&act.y=N'],
    ['with such a button beside another one', table.replace(save, (button) => button + image('buy', 'buy', 'Buy')), 'buy', '/posted t=mallory&buy.x=N&buy.y=N'],
  ] as const) {
    await t.test(what, () =>
      holdsThenSends(
        scripted(html, changesOnce()),
        async (page) => assert.equal(await page.evaluate(`document.getElementById('${id}').form?.id`), 'f'),
        [post],
        [click(`#${id}`)],
      ),
    )
  }
  for (const [where, form] of [
    ['a new tab', goingTo('_blank')],
    ['the same window', FORM],
    ['a window with a name that no frame has', goingTo('elsewhere')],
  ] as const) {
    await t.test(`with a frame that loads again, for ${where}`, () =>
      holdsThenSends(scripted(form.replace('</form>', '<iframe id="i" src="/text?n=1" onload="this.title = Number(this.title) + 1"></iframe></form>'), changesOnce()), async (page) => {
        await waitFor('the frame to load again', () => page.evaluate(`document.getElementById('i').title === '2'`), 5_000)
        assert.equal(await page.evaluate(`document.getElementById('i').contentWindow.location.search`), '?n=1')
      }),
    )
  }
})

test('a form is not sent when its submit handler takes its frame away', async (t) => {
  const acting = await start(t)
  const out = `const form = by('f'); parent.document.body.append(form);`
  const [change, away] = [`form.t.value = 'mallory';`, `frameElement.remove();`]
  const awayFirst = `const form = by('f'), { body } = parent.document; ${away} body.append(form);`
  const passive = ', { passive: true }'
  for (const [what, script, options, form = FORM] of [
    ['after a change', out + change + away, ''],
    ['before a change', out + away + change, ''],
    ['after a change, in a passive listener', out + change + away, ', { passive: true }'],
    ['before a change, in a passive listener', out + away + change, ', { passive: true }'],
    ['without a change', out + away, ''],
    ['after a change, when it goes to a new tab', out + change + away, '', goingTo('_blank')],
    ['after a change, in a passive listener, when it goes to a new tab', out + change + away, passive, goingTo('_blank')],
    ['without a change, in a passive listener, when it goes to a new tab', out + away, passive, goingTo('_blank')],
    ['after a change, in a passive listener, when it goes to a window with a name that no frame has', out + change + away, passive, goingTo('elsewhere')],
    ['before the form moves out, in a passive listener', awayFirst, passive],
    ['before the form moves out, in a passive listener, when it goes to a new tab', awayFirst, passive, goingTo('_blank')],
  ] as const) {
    await t.test(what, async () => {
      await acting.openNext(around(scripted(form, onSend(script, options))))
      await saysYes(acting, { status: 200, posts: [] })
    })
  }
  for (const target of ['_top', '_parent', 'beside']) {
    await t.test(`after the browser has read it, with the target ${target}`, async () => {
      await acting.openNext(around(scripted(goingTo(target), sendsAnd(away) + onSend(KEEPS + CHANGES)), '<iframe name="beside"></iframe>'))
      await saysYes(acting, { status: 200, posts: [] })
    })
  }
})

test('a form that did not change before the browser read it is sent once', async (t) => {
  const acting = await start(t)
  const cut = onSend(KEEPS)
  const fetches = `event.preventDefault(); fetch('/sent', { method: 'POST', body: new URLSearchParams(new FormData(by('f'))) })`
  const FETCHED: Outcome = { status: 200, submitted: true, posts: ['/sent t=1'] }
  const rows: Array<[string, string, Outcome, object[]?]> = [
    ['with a handler that keeps the event to itself', scripted(FORM, cut), GOES_OUT],
    ['by a script, with a handler that keeps the event to itself', scripted(FORM + GO, onGo(SEND) + cut), GOES_OUT, [click('#go')]],
    ['and its button is disabled after that', scripted(FORM, sendsAnd(`by('s').disabled = true`) + cut), GOES_OUT],
    ['and its field is emptied after that', scripted(FORM, sendsAnd(`by('t').value = ''`) + cut), GOES_OUT],
    ['by a request of the page', scripted(FORM, onSend(fetches)), FETCHED],
    ['by a request of the page that keeps the event to itself', scripted(FORM, onSend(KEEPS + fetches)), FETCHED],
    [
      'after a script has sent another form in a frame',
      scripted(goingTo('_blank') + OTHER_IN_FRAME, `by('s').addEventListener('click', () => ${SENDS_OTHER}); ${cut}`),
      { ...GOES_OUT, posts: [...GOES_OUT.posts, '/posted u=two'] },
    ],
    ['with a handler that takes another frame away', scripted(`${FORM}<iframe id="i" src="/text?n=1"></iframe>`, onSend(`by('i').remove()`)), GOES_OUT],
  ]
  for (const [what, path, expected, actions] of rows) {
    await t.test(what, async () => {
      await acting.openNext(path)
      await saysYes(acting, expected, actions)
    })
  }
})

test('a listener of the page that changes a form while the browser reads it does not stop an allowed form', async (t) => {
  const acting = await start(t)
  await acting.openNext(scripted(FORM, `addEventListener('formdata', () => by('f').insertAdjacentHTML('beforeend', '<input type="hidden" name="more" value="2">'), true)`))
  await saysYes(acting, GOES_OUT)
})

test('a disabled button is not in the question about a form that a script sends', async (t) => {
  const acting = await start(t)
  for (const [what, script] of [
    ['when the form is sent again after it was disabled', `${SEND}; by('s').disabled = true; ${SEND}`],
    ['when it was disabled from the start', `by('s').disabled = true; ${SEND}`],
  ] as const) {
    await t.test(what, async () => {
      await acting.openNext(scripted(FORM + GO, onGo(script)))
      const { question } = await saysYes(acting, { status: 200, submitted: true, posts: ['/posted t=1'] }, [click('#go')])
      assert.equal(question.summary.submitter, null)
    })
  }
})

test('a page goes on loading when its changed form is stopped at the end of the event', async (t) => {
  const acting = await start(t)
  const page = await acting.openNext(scripted(`${FORM}<img id="i">`, onSend(`${CHANGES} by('i').src = '/late.svg'`)))
  await saysYes(acting, NOT_SENT)
  await waitFor('the picture', () => page.evaluate(`document.getElementById('i').naturalWidth > 0`))
})
