import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Acting } from '../helpers/acting.ts'
import { startActing } from '../helpers/acting.ts'
import type { Failure } from '../helpers/api.ts'
import { captureLog } from '../helpers/log.ts'
import type { Page } from '../helpers/user.ts'
import { waitFor } from '../helpers/wait.ts'
import { given } from '../site/server.ts'

const SLOW = given('<form action="/slow"><input id="ms" name="ms" value="20000"><button id="send">Send</button></form>')
const BUSY = given(
  `<form method="post" action="/posted"><input id="ms"><button id="send">Send</button></form><script>document.forms[0].onsubmit = () => { for (const end = Date.now() + 5000; Date.now() < end;); }</script>`,
)

const ENDINGS = {
  'the engine stops': { status: 503, code: 'shutting_down', end: (acting: Acting): Promise<unknown> => acting.engine.engine.stop() },
  'the token changes': { status: 401, code: 'unauthorized', end: (acting: Acting): Promise<unknown> => acting.engine.ok({ type: 'settings.update', token: 'n'.repeat(43) }) },
}
const CALLS = {
  actions: (acting: Acting, status: number, code: string): Promise<Failure> => acting.fails(status, code, [{ type: 'click', selector: '#send' }]),
  form: (acting: Acting, status: number, code: string): Promise<Failure> => acting.formFails(status, code, { fields: [{ selector: '#ms', value: '20000' }], submit: true }),
}

const start = (t: TestContext): Promise<Acting> => startActing(t, { readyMs: 5_000 })

for (const [ending, { status, code, end }] of Object.entries(ENDINGS)) {
  for (const [route, call] of Object.entries(CALLS)) {
    test(`a call to ${route} says that it has sent a form when ${ending}`, async (t) => {
      const acting = await start(t)
      await acting.open(SLOW)
      const failed = call(acting, status, code)
      await acting.answer(await acting.question(), true)
      await waitFor('the form', () => acting.site.asked.includes('/slow'))
      await sleep(300)
      const ended = Date.now()
      const ending = end(acting)
      const { submitted, message } = await failed
      assert.equal(submitted, true, message)
      assert.ok(Date.now() - ended < 1_500)
      await ending
    })

    test(`a call to ${route} says that it may have sent a form when ${ending} and the page does not answer`, async (t) => {
      const acting = await start(t)
      await acting.open(BUSY)
      const failed = call(acting, status, code)
      await acting.answer(await acting.question(), true)
      await sleep(1_500)
      const ended = Date.now()
      const ending = end(acting)
      const { submitted } = await failed
      assert.equal(submitted, true)
      assert.ok(Date.now() - ended < 1_500)
      await ending
    })
  }

  test(`the answer has the results of the call when ${ending} after a form`, async (t) => {
    const acting = await start(t)
    await acting.open(given('<form method="post" action="/posted" target="frame"><button id="send">Send</button></form><iframe name="frame"></iframe>'))
    const failed = acting.fails(status, code, [{ type: 'click', selector: '#send' }, { type: 'wait', ms: 20_000 }])
    await acting.answer(await acting.question(), true)
    await waitFor('the form', () => acting.site.posts.length === 1)
    await sleep(1_000)
    const ending = end(acting)
    const { submitted, mayHaveSent, tabId, index, results } = await failed
    assert.equal(mayHaveSent, undefined)
    assert.deepEqual([submitted, tabId, index, results?.map(({ submitted }) => submitted)], [true, acting.tabId, 1, [true]])
    await ending
  })

  test(`a call that has sent no form says so when ${ending}`, async (t) => {
    const acting = await start(t)
    await acting.open(SLOW)
    const failed = acting.fails(status, code, [{ type: 'wait', ms: 20_000 }])
    await sleep(500)
    const ending = end(acting)
    assert.equal((await failed).submitted, undefined)
    await ending
  })
}

test('an action that fails after a form says only that the form was sent', async (t) => {
  const acting = await start(t)
  await acting.open(given('<form method="post" action="/posted" target="frame"><button id="send">Send</button></form><iframe name="frame"></iframe>'))
  const failed = acting.fails(404, 'element_not_found', [{ type: 'click', selector: '#send' }, { type: 'click', selector: '#none' }])
  await acting.answer(await acting.question(), true)
  const { submitted, mayHaveSent, message } = await failed
  assert.equal(acting.site.posts.length, 1)
  assert.deepEqual([submitted, mayHaveSent], [true, undefined])
  assert.equal(message, 'The page does not have this element, or no longer. This call can have sent a form before that. Read the content of the page before you do anything else.')
})

const leads = (to: string): string => given(`<button id="go">Go</button><script>document.getElementById('go').onclick = () => { location = '${to}' }</script>`)
/** A page whose button leads to one that comes after `ms` and sends its form 400 ms later. */
async function openLeading(acting: Acting, ms: number): Promise<Page> {
  const page = await acting.open(leads('/late'))
  await page.route('**/late', async (route) => {
    await sleep(ms)
    const body = `<form method="post" action="/posted"><input name="a" value="1"></form><script>setTimeout(() => document.forms[0].requestSubmit(), 400)</script>`
    await route.fulfill({ contentType: 'text/html', body: `<!doctype html><body>${body}` })
  })
  return page
}
/** The call ends soon after its last action, also when the tab is on its way. */
const SHORT = { submitMs: 500, arriveMs: 300, readyMs: 800 }
const GO = { type: 'click', selector: '#go' }

for (const [what, ms, status, action] of [
  ['is on its way', 6_000, 504, { type: 'wait', ms: 25_000 }],
  ['has just come', 1_200, 404, { type: 'click', selector: '#gone' }],
] as const) {
  test(`a page sends no form of its own after a call that failed while it ${what}`, async (t) => {
    const acting = await startActing(t, SHORT)
    const page = await openLeading(acting, ms)
    const answer = await acting.agent.call('POST', `/tabs/${acting.tabId}/actions`, { body: { actions: [GO, action], timeoutMs: 20_000 } })
    assert.equal(answer.status, status, JSON.stringify(answer.body))
    assert.equal(page.url().endsWith('/late'), what === 'has just come')
    await waitFor('the page', () => page.url().endsWith('/late'))
    await sleep(1_500)
    assert.deepEqual([acting.site.posts, acting.questions], [[], []])
  })
}

test('a tab closes at once while the guard stays in it after a call', async (t) => {
  const log = captureLog(t)
  const acting = await startActing(t, { ...SHORT, stayMs: 20_000 })
  await acting.open(leads('/silent'))
  const called = performance.now()
  await acting.act([GO])
  const began = performance.now()
  assert.ok(began - called < 15_000, 'the guard was gone by then')
  assert.equal((await acting.agent.call('DELETE', `/tabs/${acting.tabId}`)).status, 204)
  const took = performance.now() - began
  t.diagnostic(`${Math.round(took)} ms`)
  assert.ok(took < 500, `${took} ms`)
  await sleep(500)
  assert.doesNotMatch(log(), / error /)
})

test('the guard leaves the other tabs of a call at once when the tab that it stays for closes', async (t) => {
  const acting = await startActing(t, { ...SHORT, stayMs: 20_000 })
  const form = given('<form method="post" action="/posted"><button id="send">Send</button></form>')
  const opener = await acting.open(given(`<button id="go">Go</button><script>document.getElementById('go').onclick = () => { open(${JSON.stringify(form)}) }; const leave = () => { location = '/silent' }</script><button id="leave" onclick="leave()">Leave</button>`))
  const calling = acting.act([GO, { type: 'wait', selector: '#ready' }, { type: 'click', selector: '#leave' }])
  await acting.otherTabs(1)
  const other = acting.page
  assert.notEqual(other, opener)
  await opener.evaluate(`document.body.insertAdjacentHTML('beforeend', '<p id="ready">Ready</p>')`)
  await calling
  await other.click('#send')
  await sleep(500)
  assert.deepEqual(acting.site.posts, [])
  assert.equal((await acting.agent.call('DELETE', `/tabs/${acting.tabId}`)).status, 204)
  const began = performance.now()
  // A press is held while the guard is still there, so the user presses until the form goes out.
  await waitFor('the post of the user', async () => {
    await other.click('#send')
    await sleep(100)
    return acting.site.posts.length > 0
  })
  const took = performance.now() - began
  t.diagnostic(`${Math.round(took)} ms`)
  assert.ok(took < 5_000, `${took} ms`)
  assert.deepEqual(acting.questions, [])
})
