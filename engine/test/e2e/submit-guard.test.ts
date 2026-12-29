import assert from 'node:assert/strict'
import type { EventEmitter } from 'node:events'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Acting } from '../helpers/acting.ts'
import { startActing } from '../helpers/acting.ts'
import { tempDir } from '../helpers/cleanup.ts'
import type { Page } from '../helpers/user.ts'
import { waitFor } from '../helpers/wait.ts'
import { given } from '../site/server.ts'

const click = (selector: string): object => ({ type: 'click', selector })

type Making = (acting: Acting) => Promise<object>

const make = (action: object | Making, acting: Acting): Promise<object> | object => (typeof action === 'function' ? (action as Making)(acting) : action)

interface Case {
  what: string
  path?: string
  action: object | Making
  button: string | null
  post: { path: string; body: RegExp }
}

const first = { path: '/posted', body: /^title=Hello&sort=a&action=first$/ }

const HELD: Case[] = [
  { what: 'a select that sends when it changes', action: { type: 'select', selector: '#sort', value: 'b' }, button: 'First', post: { path: '/posted', body: /sort=b&action=first$/ } },
  { what: 'a button that sends once the mouse is over it', action: click('#hover'), button: 'Hover', post: { path: '/posted', body: /action=hover$/ } },
  { what: 'a button that sends once it is pressed', action: click('#down'), button: 'Down', post: { path: '/posted', body: /action=down$/ } },
  { what: 'a script that sends 200 ms after a click', action: click('#late'), button: 'First', post: first },
  { what: 'a script that sends twice', action: click('#twice'), button: 'First', post: first },
  { what: 'a form in a frame', action: async (acting) => ({ type: 'click', ref: await acting.ref('button', 'Go') }), button: 'Send frame', post: { path: '/posted', body: /^inside=in&from=frame$/ } },
  { what: 'a form in a shadow root', action: async (acting) => ({ type: 'select', ref: await acting.ref('combobox', 'Deep choice'), value: 'two' }), button: 'Send shadow', post: { path: '/posted', body: /choice=two&from=shadow$/ } },
  { what: 'a form whose answer opens in a new tab', action: click('#blank'), button: 'Blank', post: { path: '/posted', body: /action=blank$/ } },
  { what: 'a form that hides the names of its own properties', path: '/submit/hiding', action: click('#late'), button: null, post: { path: '/posted', body: /^action=action-value&method=method-value/ } },
]

test('a form that is sent in another way is held until the user allows it', async (t) => {
  const acting = await startActing(t, { submitMs: 500 })
  for (const { what, path = '/submit/scripts', action, button, post } of HELD) {
    await t.test(what, async () => {
      const [asked, posts] = [acting.questions.length, acting.site.posts.length]
      const page = await acting.open(path)
      const denied = acting.fails(403, 'approval_denied', [await make(action, acting)])
      const question = await acting.question(asked)
      const submitter = question.summary.submitter as { label: string } | null
      assert.deepEqual([submitter && submitter.label, question.summary.target, question.summary.method], [button, `${acting.site.url}/posted`, 'POST'])
      await acting.answer(question, false)
      assert.deepEqual([(await denied).index, acting.site.posts.length], [0, posts])

      await page.reload()
      const allowed = acting.act([await make(action, acting)])
      const second = await acting.question(asked + 1)
      await sleep(100)
      assert.equal(acting.site.posts.length, posts)
      await acting.answer(second, true)
      assert.equal((await allowed).results[0]?.submitted, true)
      await waitFor('the post', () => acting.site.posts.length > posts)
      // One too many would come at once.
      await sleep(200)
      const sent = acting.site.posts.slice(posts)
      assert.deepEqual(sent.map(({ path }) => path), [post.path])
      assert.match(sent[0]?.body ?? '', post.body)
      assert.equal(acting.questions.length, asked + 2)
    })
  }
})

test('a button that changes on the way of the mouse is not pressed', async (t) => {
  const acting = await startActing(t)
  const pressed = (page: Page): Promise<string> => page.evaluate<string>('document.documentElement.className')
  const page = await acting.open('/submit/scripts')
  const denied = acting.fails(403, 'approval_denied', [click('#hover')])
  await acting.answer(await acting.question(), false)
  await denied
  assert.equal(await pressed(page), '')

  // Under the mouse the allowed button makes room for another one.
  const other = await acting.open('/submit')
  await other.evaluate(`{
    const form = document.getElementById('whole')
    form.addEventListener('mouseenter', () => { form.innerHTML = form.innerHTML.replaceAll('hole', 'rong') })
  }`)
  const stale = acting.fails(409, 'approval_stale', [click('#whole')])
  await acting.answer(await acting.question(1), true)
  await stale
  assert.deepEqual([await pressed(other), acting.site.posts, acting.questions.length], ['', [], 2])

  // The allowed button does something else by then.
  const third = await acting.open('/submit')
  await third.evaluate(`document.getElementById('save').addEventListener('mouseenter', (event) => { event.target.type = 'button' })`)
  const changed = acting.fails(409, 'approval_stale', [click('#save')])
  await acting.answer(await acting.question(2), true)
  await changed
  assert.equal(await pressed(third), '')
})

test('a form in a closed shadow root is held', async (t) => {
  const acting = await startActing(t)
  await acting.open('/submit/scripts')
  const denied = acting.fails(403, 'approval_denied', [click('#closed')])
  const { summary } = await acting.question()
  assert.deepEqual((summary.submitter as { value: string }).value, 'shadow')
  await acting.answer(await acting.question(), false)
  await denied
  assert.deepEqual(acting.site.posts, [])
})

test('a page that sends its data from its own submit handler is held', async (t) => {
  const acting = await startActing(t)
  await acting.open('/submit/scripts')
  const call = acting.act([click('#fetch')])
  const question = await acting.question()
  await sleep(100)
  assert.deepEqual(acting.site.posts, [])
  await acting.answer(question, true)
  await call
  await waitFor('the post', () => acting.site.posts.length > 0)
  assert.deepEqual(acting.site.posts, [{ path: '/fetched', body: 'n' }])
})

test('a page that comes during a call has the guard too', async (t) => {
  const acting = await startActing(t, { submitMs: 500 })
  const page = await acting.open('/submit')
  await page.evaluate(`document.getElementById('link').href = '/submit/itself'`)
  const call = acting.fails(403, 'approval_denied', [click('#link')])
  const question = await acting.question()
  assert.equal(question.url, `${acting.site.url}/submit/itself`)
  await acting.answer(question, false)
  await call
  assert.deepEqual(acting.site.posts, [])
})

test('a form that nobody clicked may open its answer in a new tab after Allow', async (t) => {
  const acting = await startActing(t, { submitMs: 5_000 })
  const page = await acting.open('/submit')
  await page.evaluate(`document.getElementById('link').href = '/submit/itself/blank'`)
  const call = acting.act([click('#link')])
  await acting.answer(await acting.question(), true)
  assert.deepEqual((await call).results.map(({ submitted, openedTabs }) => [submitted, openedTabs?.length]), [[true, 1]])
  assert.deepEqual(acting.site.posts, [{ path: '/posted', body: 'a=1' }])
})

test('what the user allowed passes once and only as it was shown', async (t) => {
  const acting = await startActing(t)
  // The page sends the same form again from the click that was allowed.
  const page = await acting.open('/submit/scripts')
  await page.evaluate(`document.getElementById('first').addEventListener('click', () => { setTimeout(() => document.getElementById('form').requestSubmit(document.getElementById('first'))) })
    document.getElementById('form').addEventListener('submit', (event) => { event.preventDefault(); fetch('/fetched', { method: 'POST' }) })`)
  const call = acting.fails(403, 'approval_denied', [click('#first')])
  await acting.answer(await acting.question(), true)
  await acting.answer(await acting.question(1), false)
  await call
  assert.deepEqual(acting.site.posts.map(({ path }) => path), ['/fetched'])

  // The label of the button may change while it is pressed.
  await acting.open('/submit/scripts')
  const relabelled = acting.act([click('#relabel')])
  await acting.answer(await acting.question(2), true)
  assert.equal((await relabelled).title, 'Posted')
  assert.equal(acting.questions.length, 3)

  // A value that is another one by then is a new question.
  await acting.open('/submit/scripts')
  const rewritten = acting.act([click('#rewrite')])
  await acting.answer(await acting.question(3), true)
  const again = await acting.question(4)
  assert.equal((again.summary.fields as Array<{ value: string }>)[0]?.value, 'Changed')
  await acting.answer(again, true)
  await rewritten
  assert.match(acting.site.posts.at(-1)?.body ?? '', /^title=Changed/)
  assert.equal(acting.site.posts.length, 3)
})

/** Sends the form as the user would, without the engine. */
async function userSends(acting: Acting, page: Page): Promise<void> {
  const posts = acting.site.posts.length
  if (!page.url().endsWith('/submit')) await page.goto(`${acting.site.url}/submit`)
  const inFrame = page.frames().find((frame) => frame !== page.mainFrame())
  await inFrame?.evaluate(`document.querySelector('form').addEventListener('submit', (event) => { event.preventDefault(); fetch('/fetched', { method: 'POST' }) })`)
  await inFrame?.click('#send')
  await waitFor('the post of the frame', () => acting.site.posts.length === posts + 1, 2_000)
  await page.click('#save')
  await waitFor('the post of the page', () => acting.site.posts.length === posts + 2, 2_000)
}

test('the guard is gone after every end of a call', async (t) => {
  const acting = await startActing(t, { approvalMs: 400, readyMs: 500, waitMs: 400 })
  const act = (actions: object[], fields = {}, signal?: AbortSignal): Promise<unknown> =>
    acting.agent.call('POST', `/tabs/${acting.tabId}/actions`, { body: { actions, ...fields }, ...(signal ? { signal } : {}) })
  const abandon = async (actions: object[], isTime: () => Promise<unknown>): Promise<void> => {
    const client = new AbortController()
    const call = act(actions, {}, client.signal)
    await isTime()
    client.abort()
    await assert.rejects(call)
    // The next call on the tab waits for the end of the one before.
    await acting.content()
  }
  const ends: Array<[string, (page: Page) => Promise<unknown>]> = [
    ['done', () => acting.act([click('#agree')])],
    ['done with a form', () => acting.form({ fields: [{ selector: '#title', value: 'x' }] })],
    ['an error', () => acting.fails(404, 'element_not_found', [click('#agree'), click('#none')])],
    // The action gives up by itself. At the deadline of the call the engine would close the tab.
    ['an action that waited in vain', () => acting.fails(504, 'timeout', [{ type: 'wait', selector: '#none' }])],
    ['Deny', async () => {
      const call = acting.fails(403, 'approval_denied', [click('#save')])
      await acting.answer(await acting.question(acting.questions.length), false)
      await call
    }],
    ['no answer', () => acting.fails(408, 'approval_timeout', [click('#save')])],
    ['a client that left during a question', () => abandon([click('#save')], () => acting.question(acting.questions.length))],
    ['a client that left during the typing', (page) => abandon([{ type: 'type', selector: '#title', text: 'x'.repeat(2_000) }], () => waitFor('a key', async () => (await page.inputValue('#title')).startsWith('x')))],
  ]
  for (const [end, run] of ends) {
    await t.test(end, async () => {
      const page = await acting.open('/submit')
      await run(page)
      await userSends(acting, page)
    })
  }
  await t.test('a page the browser kept for the way back', async () => {
    const page = await acting.open('/submit')
    await page.evaluate(`document.getElementById('link').href = '/'; globalThis.kept = true`)
    await acting.act([click('#link')])
    await page.goBack()
    assert.equal(await page.evaluate('globalThis.kept'), true)
    await userSends(acting, page)
  })
  await t.test('a tab that was closed', async () => {
    const page = await acting.open('/submit')
    const [other] = page.context().pages()
    const call = acting.fails(404, 'tab_not_found', [click('#save')])
    await acting.question(acting.questions.length)
    await acting.agent.call('DELETE', `/tabs/${acting.tabId}`)
    await call
    assert.ok(other)
    await userSends(acting, other)
  })
})

test('the guard is gone a moment after a page that leaves when the call ends stays after all', async (t) => {
  const submitMs = 1_500
  const acting = await startActing(t, { readyMs: 500, submitMs })
  const page = await acting.open('/submit')
  await page.evaluate(`document.getElementById('link').href = '/silent'`)
  await acting.act([click('#link')])
  const protocol = await page.context().newCDPSession(page)
  await protocol.send('Page.stopLoading')
  const stopped = performance.now()
  await sleep(300)
  await page.click('#save')
  t.diagnostic(`pressed ${Math.round(performance.now() - stopped)} ms after the end of the way`)
  await sleep(stopped + submitMs + 1_000 - performance.now())
  assert.deepEqual([acting.site.posts, acting.questions], [[], []])
  await page.click('#save')
  await waitFor('the post of the second press', () => acting.site.posts.length === 1, 2_000)
  await userSends(acting, page)
})

const GO = '<button id="go" type="button">Go</button>'
const FORM = '<form id="f" method="post" action="/posted"><input name="t" value="1"><button id="s">Save</button></form>'
const scripted = (html: string, script: string): string => given(`${html}<script>const by = (id) => document.getElementById(id); ${script}</script>`)
/** A page with this form in a shadow root. The user sends it with a button of the page. */
const inShadow = (mode: string, onGo = '', onUser = ''): string =>
  scripted(
    `<div id="h"></div>${GO}<button id="user" type="button">User</button>`,
    `const host = by('h'); const root = host.attachShadow({ mode: '${mode}' }); root.innerHTML = ${JSON.stringify(FORM)}; by('go').onclick = () => { ${onGo} }; by('user').onclick = () => { ${onUser}; root.getElementById('s').click() }`,
  )

test('the user can send a form in a shadow root after a call', async (t) => {
  const acting = await startActing(t)
  for (const [what, path] of [
    ['an open one', inShadow('open')],
    ['a closed one', inShadow('closed')],
    ['one that left the page during the call and is back', inShadow('open', 'host.remove()', 'document.body.append(host)')],
  ] as const) {
    await t.test(what, async () => {
      const posts = acting.site.posts.length
      const page = await acting.open(path)
      await acting.act([click('#go')])
      await page.click('#user')
      await waitFor('the post of the user', () => acting.site.posts.length === posts + 1, 2_000)
    })
  }
})

test('a form that a script sends twice is asked about and sent once', async (t) => {
  // A second question would wait for an answer that never comes.
  const acting = await startActing(t, { submitMs: 500, approvalMs: 5_000 })
  // The answer comes into a frame, so that the page stays and could send both.
  const form = FORM.replace('<form', '<form target="x"')
  await acting.open(scripted(`${form}<iframe name="x"></iframe>${GO}`, `by('go').onclick = () => { by('f').requestSubmit(by('s')); by('f').requestSubmit(by('s')) }`))
  const call = acting.act([click('#go')])
  await acting.answer(await acting.question(), true)
  await call
  await waitFor('the post', () => acting.site.posts.length > 0)
  // One too many would come at once.
  await sleep(200)
  assert.deepEqual([acting.questions.length, acting.site.posts.length], [1, 1])
})

test('a client that leaves while the button is down does not send the form', async (t) => {
  // The pause between down and up is the longest part of this click.
  const acting = await startActing(t, { pace: 10 })
  const page = await acting.open('/submit/scripts')
  await page.evaluate(`document.getElementById('down').addEventListener('mousedown', () => { document.title = 'down' })`)
  const client = new AbortController()
  const call = acting.agent.call('POST', `/tabs/${acting.tabId}/actions`, { body: { actions: [click('#down')] }, signal: client.signal })
  await waitFor('the button to go down', async () => (await page.title()) === 'down')
  client.abort()
  await assert.rejects(call)
  await acting.content()
  await sleep(300)
  assert.deepEqual([acting.site.posts, acting.questions, page.url()], [[], [], `${acting.site.url}/submit/scripts`])
})

test('no window of the system opens for a file', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open('/submit/kinds')
  let choosers = 0
  for (const selector of ['#file', '#file-label']) {
    const { message } = await acting.fails(400, 'bad_request', [click(selector)])
    assert.match(message, /"upload"/)
  }
  const listening = (): number => (page as unknown as EventEmitter).listenerCount('filechooser')
  assert.equal(listening(), 0)
  // A listener of its own would keep the window away too, so this one only counts during the call.
  const count = (): void => void choosers++
  await page.evaluate(`document.getElementById('chooser').addEventListener('click', () => { document.title = 'clicked' })`)
  const call = acting.act([click('#chooser'), { type: 'wait', ms: 300 }])
  await waitFor('the call to listen', () => listening() === 1)
  page.on('filechooser', count)
  await call
  page.off('filechooser', count)
  assert.deepEqual([choosers, await page.title(), listening()], [1, 'clicked', 0])
  assert.equal(await page.evaluate(`document.getElementById('file').files.length`), 0)
})

test('a form that is sent as soon as a file is there is held', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open('/upload')
  await page.evaluate(`document.getElementById('file').addEventListener('change', (event) => event.target.form.requestSubmit())`)
  const path = join(tempDir(t), 'a.txt')
  writeFileSync(path, 'hello')
  const call = acting.act([{ type: 'upload', selector: '#file', path }])
  await acting.answer(await acting.question(), true)
  const question = await acting.question(1)
  assert.deepEqual([question.kind, (question.summary.fields as Array<{ files: unknown }>)[0]?.files], ['submit', [{ name: 'a.txt', size: 5 }]])
  assert.deepEqual(acting.site.posts, [])
  await acting.answer(question, true)
  assert.equal((await call).title, 'Uploaded')
})
