import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Limits } from '../../src/limits.ts'
import type { ApprovalRequest } from '../../src/protocol.ts'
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
const scripted = (html: string, script: string): string => given(`${html}<script>const by = (id) => document.getElementById(id);${script}</script>`)
const onGo = (script: string): string => `by('go').onclick = () => { ${script} };`
const start = (t: TestContext, limits: Partial<Limits> = {}): Promise<Acting> => startActing(t, { submitMs: 500, ...limits })

/** The button takes the tab to this page after `ms`. */
const leads = (to: string, ms: number): string => scripted(GO, onGo(`setTimeout(() => { location = ${JSON.stringify(to)} }, ${ms})`))
/** Sends its form in its first script. */
const SENDS = `${FORM}<script>document.forms[0].requestSubmit()</script>`

/** The site answers this path with the page or, without one, with an empty script, that long after it was asked. */
async function answersLate(page: Page, path: string, ms: number, body?: string): Promise<void> {
  await page.route(`**${path}`, async (route) => {
    await sleep(ms)
    await route.fulfill(body === undefined ? { contentType: 'text/javascript', body: '' } : { contentType: 'text/html', body: `<!doctype html><body>${body}` })
  })
}

/** The user is asked once and says yes. */
async function isAskedAndSent(acting: Acting, actions: object[], fields: object = {}): Promise<ApprovalRequest> {
  const calling = acting.act(actions, fields)
  const question = await acting.question()
  await acting.answer(question, true)
  assert.equal((await calling).results.at(-1)?.submitted, true)
  assert.deepEqual([acting.questions.length, acting.site.posts.length], [1, 1])
  return question
}

async function isAskedAndNotSent(acting: Acting, actions: object[]): Promise<void> {
  const [asked, posts] = [acting.questions.length, acting.site.posts.length]
  const denied = acting.fails(403, 'approval_denied', actions)
  await acting.answer(await acting.question(asked), false)
  await denied
  await sleep(200)
  assert.deepEqual([acting.questions.length, acting.site.posts.length], [asked + 1, posts])
}

test('frames of another site that hang cost neither the time of a call nor the tab', async (t) => {
  const log = captureLog(t)
  const frames = (count: number): string =>
    `for (let n = 0; n < ${count}; n++) { const frame = document.createElement('iframe'); frame.src = 'http://localhost:' + location.port + '/loop?ms=1500&n=' + n; document.body.append(frame) }`
  for (const count of [1, 5]) {
    await t.test(`${count} of them`, async (t) => {
      // A browser of its own, because all pages of a site can share the process that hangs.
      const acting = await start(t)
      await acting.open(scripted(FORM + GO, `${frames(count)} ${onGo('')}`))
      await sleep(2_500)
      const begin = performance.now()
      await acting.act([click('#go'), click('#go'), click('#go')])
      const took = performance.now() - begin
      t.diagnostic(`${count} frames: ${Math.round(took)} ms`)
      assert.ok(took < 12_000, `${took} ms`)
      assert.ok((await acting.agent.tabs('work')).some(({ id }) => id === acting.tabId))
      // The page itself is still guarded and the user can send its form later.
      await isAskedAndNotSent(acting, [click('#s')])
      const posts = acting.site.posts.length
      await acting.page.click('#s')
      await waitFor('the post of the user', () => acting.site.posts.length === posts + 1)
    })
  }
  assert.ok(!log().includes('did not answer at the end'))
})

test('a form is held also when a navigation is pending for longer than ten seconds', async (t) => {
  const acting = await start(t)
  await acting.open(scripted(FORM + GO, onGo(`location = '/slow?ms=25000'; setTimeout(() => by('f').requestSubmit(by('s')), 11000)`)))
  await acting.agent.call('POST', `/tabs/${acting.tabId}/actions`, { body: { actions: [click('#go'), wait(13_000)] } })
  assert.deepEqual(acting.site.posts, [])
})

test('the user can send a form in a page that comes back and hid that it left', async (t) => {
  const acting = await start(t)
  for (const events of [['pagehide'], ['pagehide', 'beforeunload', 'pageshow', 'visibilitychange']]) {
    await t.test(events.join(), async () => {
      const page = await acting.open(
        scripted(`${FORM}<a id="link" href="/">Leave</a>`, `for (const name of ${JSON.stringify(events)}) addEventListener(name, (event) => event.stopImmediatePropagation(), true)`),
      )
      await page.evaluate('globalThis.kept = true')
      await acting.act([click('#link')])
      await page.goBack()
      assert.equal(await page.evaluate('globalThis.kept'), true)
      const posts = acting.site.posts.length
      await page.click('#s')
      await waitFor('the post of the user', () => acting.site.posts.length === posts + 1, 2_000)
    })
  }
})

test('the guard in a frame that nobody can reach stops with the time of the call', async (t) => {
  const acting = await start(t)
  // The loop begins in the call and ends after it.
  const loop = given(`${FORM}<script>onmessage = () => { const end = Date.now() + 9000; while (Date.now() < end); document.title = 'free' }</script>`)
  const page = await acting.open(
    scripted(GO, `const frame = document.createElement('iframe'); frame.src = 'http://localhost:' + location.port + ${JSON.stringify(loop)}; document.body.append(frame); ${onGo(`frame.contentWindow.postMessage('', '*')`)}`),
  )
  await waitFor('the frame', () => page.frames().length === 2)
  await sleep(500)
  await acting.act([click('#go')], { timeoutMs: 14_000 })
  const frame = page.frames()[1]
  assert.ok(frame)
  await frame.click('#s')
  await waitFor('the post of the user', () => acting.site.posts.length === 1, 3_000)
})

test('a form is held in a page that waits for its next page while the user takes long to answer about another tab', async (t) => {
  const acting = await start(t, { readyMs: 1_000, arriveMs: 1_000 })
  const popup = given(`${FORM}<script>setTimeout(() => document.getElementById('f').requestSubmit(), 1000)</script>`)
  await acting.open(scripted(FORM + GO, onGo(`open(${JSON.stringify(popup)}); location = '/silent'; setTimeout(() => by('f').requestSubmit(by('s')), 13000)`)))
  const clicked = Date.now()
  const denied = acting.fails(403, 'approval_denied', [click('#go')], { timeoutMs: 10_000 })
  const question = await acting.question()
  assert.ok(Date.now() - clicked < 10_000)
  await sleep(clicked + 14_000 - Date.now())
  assert.deepEqual(acting.site.posts, [])
  await acting.answer(question, false)
  await denied
  await sleep(500)
  assert.deepEqual(acting.site.posts, [])
})

test('the guard in a page that waits for the next one stops with the time of the call', async (t) => {
  // The time that the user could still take for an answer or a challenge counts too, so there is next to none.
  const acting = await start(t, { approvalMs: 100, challengeGraceMs: 100 })
  // Nothing from outside gets into such a page, so its own script sends the form in place of the user.
  await acting.open(scripted(FORM + GO, onGo(`location = '/silent'; setTimeout(() => by('f').requestSubmit(by('s')), 15500)`)))
  await acting.act([click('#go')], { timeoutMs: 14_000, challengeTimeoutMs: 0 })
  assert.deepEqual(acting.site.posts, [])
  await waitFor('the post', () => acting.site.posts.length === 1, 5_000)
})

test('the guard in a page that waits for the next one also stays for the time that a challenge may take to pass', async (t) => {
  const acting = await start(t, { approvalMs: 100, challengeGraceMs: 6_000 })
  await acting.open(scripted(FORM + GO, onGo(`location = '/silent'; setTimeout(() => by('f').requestSubmit(by('s')), 15500)`)))
  await acting.act([click('#go')], { timeoutMs: 14_000, challengeTimeoutMs: 0 })
  await sleep(8_000)
  assert.deepEqual(acting.site.posts, [])
})

test('a call with little time left does not wait for a second page after its last action', async (t) => {
  const acting = await start(t)
  await acting.open(scripted(GO, onGo(`setTimeout(() => { location = '/slow?ms=3000' }, 300)`)))
  await acting.act([click('#go')], { timeoutMs: 3_000 })
  assert.ok((await acting.agent.tabs('work')).some(({ id }) => id === acting.tabId))
})

test('a page that goes on to itself all the time is waited for only once after the last action', async (t) => {
  // On a busy machine the page can need more than the usual 100 ms between two of its steps. The tab counts as quiet
  // then and gets a second wait.
  const acting = await start(t, { reactMs: 1_000 })
  for (const timeoutMs of [10_000, 60_000]) {
    await t.test(`in a call of ${timeoutMs} ms`, async (t) => {
      await acting.openNext(scripted(GO, onGo(`location = '/restless'`)))
      const begin = performance.now()
      await acting.act([click('#go')], { timeoutMs })
      const took = performance.now() - begin
      t.diagnostic(`${Math.round(took)} ms`)
      assert.ok(took < 9_500, `${took} ms`)
    })
  }
})

test('the last action waits for the rest of a page that is still loading, whenever the page has come', async (t) => {
  const half = `<form id="f" method="post" action="/posted"><input name="early" value="1"></form><script>document.forms[0].requestSubmit()</script><script src="/late.js"></script><input form="f" name="late" value="2">`
  // The times of the page are counted from its request. In the first two rows the tab leaves after the end of the click,
  // which would wait for the page itself, and before the tab counts as quiet.
  const rows: Array<[string, { after: number; page: number; script: number; limits?: Partial<Limits> }]> = [
    ['in the wait after the action', { after: 300, page: 3_900, script: 3_000, limits: { reactMs: 500 } }],
    ['in the time in which the page is watched', { after: 300, page: 5_700, script: 3_000, limits: { reactMs: 500, submitMs: 2_000 } }],
    ['in the second wait', { after: 300, page: 4_500, script: 1_500 }],
  ]
  for (const [what, { after, page: pageMs, script, limits }] of rows) {
    await t.test(what, async (t) => {
      const acting = await start(t, limits)
      const page = await acting.open(leads('/late', after))
      await answersLate(page, '/late', pageMs, half)
      await answersLate(page, '/late.js', script)
      const { summary } = await isAskedAndSent(acting, [click('#go')])
      assert.deepEqual((summary as { fields: Array<{ name: string }> }).fields.map(({ name }) => name), ['early', 'late'])
    })
  }
})

test('a call with some time left waits for the page that comes a moment after its last action', async (t) => {
  const acting = await start(t)
  const page = await acting.open(leads('/late', 300))
  await answersLate(page, '/late', 1_000, SENDS)
  await isAskedAndSent(acting, [click('#go')], { timeoutMs: 7_000 })
})

test('the last action waits for a page to which the tab goes on while the one before is loading', async (t) => {
  const acting = await start(t)
  const page = await acting.open(leads('/first', 50))
  await answersLate(page, '/first', 0, '<script src="/on.js"></script>')
  await page.route('**/on.js', async (route) => {
    await sleep(300)
    // In a script that holds up the page, the content of this page would only count as there when the next one is.
    await route.fulfill({ contentType: 'text/javascript', body: `addEventListener('DOMContentLoaded', () => { location = '/late' })` })
  })
  await answersLate(page, '/late', 1_000, SENDS)
  await isAskedAndSent(acting, [click('#go')])
})

test('a call with little time left does not wait for the answer to a form that the user has allowed', async (t) => {
  const sending = (ms: number): string => scripted(`<form id="f" method="post" action="/slow?ms=${ms}"><input name="t" value="1"></form>${GO}`, onGo(`by('f').requestSubmit()`))
  await t.test('at its end', async (t) => {
    const acting = await start(t)
    await acting.open(sending(5_000))
    await isAskedAndSent(acting, [click('#go')], { timeoutMs: 5_000 })
    assert.ok((await acting.agent.tabs('work')).some(({ id }) => id === acting.tabId))
  })
  await t.test('but between two actions it does', async (t) => {
    // The second action needs its time too, so the page is watched only shortly after it.
    const acting = await start(t, { submitMs: 50 })
    await acting.open(sending(3_500))
    const calling = acting.act([click('#go'), click('p')], { timeoutMs: 6_000 })
    await acting.answer(await acting.question(), true)
    assert.deepEqual((await calling).results.map(({ submitted }) => submitted), [true, undefined])
    assert.equal(acting.site.posts.length, 1)
  })
})

test('a closed shadow root is found when the word for a form goes away with it', async (t) => {
  const acting = await start(t)
  const makeRoot = `const root = by('host').attachShadow({ mode: 'closed' }); root.innerHTML = ${JSON.stringify(FORM)}; setTimeout(() => root.querySelector('form').requestSubmit(), 600)`
  for (const [what, before, gone] of [
    ['a text', '<p id="old">&lt;form&gt;</p>', `by('old').remove()`],
    ['an attribute', '<p id="old" title="&lt;form&gt;">Old</p>', `by('old').remove()`],
    ['another closed root', '<div id="old"></div>', `by('old').remove()`],
  ] as const) {
    await t.test(what, async () => {
      const other = what === 'another closed root' ? `by('old').attachShadow({ mode: 'closed' }).innerHTML = '<form></form>';` : ''
      await acting.open(scripted(`${before}<div id="host"></div>${GO}`, `${other} ${onGo(`setTimeout(() => { ${gone}; ${makeRoot} }, 1000)`)}`))
      // It comes in the middle of the wait, when nothing else makes the engine look everywhere.
      await isAskedAndNotSent(acting, [click('#go'), wait(2_500)])
    })
  }
})
