import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Frame } from 'patchright'
import { Happenings } from '../../src/happenings.ts'
import type { Limits } from '../../src/limits.ts'
import type { ApprovalRequest } from '../../src/protocol.ts'
import type { ActionsAnswer } from '../../src/tabs.ts'
import type { Acting } from '../helpers/acting.ts'
import { startActing } from '../helpers/acting.ts'
import { assertError } from '../helpers/api.ts'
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
  // The answer comes about 10.5 seconds after the click, so the page sends about 5 seconds after it.
  await waitFor('the post', () => acting.site.posts.length === 1, 8_000)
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
  // The page comes long after the call has ended, so a call that waits for it runs out of time.
  await acting.open(scripted(GO, onGo(`setTimeout(() => { location = '/slow?ms=20000' }, 300)`)))
  // Below 4,100 ms the engine keeps no time for a second wait. After the click it still needs 600 ms and one second
  // for a look at the tab, which leaves the rest for the click itself.
  await acting.act([click('#go')], { timeoutMs: 4_000 })
  assert.ok((await acting.agent.tabs('work')).some(({ id }) => id === acting.tabId))
})

for (const [what, call] of [
  ['a call', (acting: Acting) => acting.act([click('#go')], { timeoutMs: 4_000 })],
  ['a form call', (acting: Acting) => acting.form({ fields: [{ selector: '#t', value: '2' }], submit: false, timeoutMs: 4_000 })],
] as const) {
  test(`${what} whose tab is on its way at its end does not ask the page for its status`, async (t) => {
    const acting = await start(t)
    const page = await acting.open(scripted(FORM + GO, `by('go').onclick = by('t').oninput = () => { setTimeout(() => { location = '/slow?ms=20000' }, 300) };`))
    const evaluate = page.evaluate.bind(page) as (work: unknown, argument?: unknown) => Promise<unknown>
    let looks = 0
    page.evaluate = (async (work: unknown, argument?: unknown) => {
      // Only the look at the end of a call reads the status of the page.
      if (typeof work === 'string' && work.includes('responseStatus')) looks++
      return evaluate(work, argument)
    }) as Page['evaluate']
    const { url, arriving }: Pick<ActionsAnswer, 'url' | 'arriving'> = await call(acting)
    assert.deepEqual([looks, new URL(url).pathname, arriving], [0, '/given', true])
  })
}

test('a call whose tab is on its way at its end does not wait for the end of the recording that keeps the tab drawing', async (t) => {
  const log = captureLog(t)
  const acting = await start(t)
  await acting.open(leads('/slow?ms=20000', 300))
  const { arriving }: Partial<ActionsAnswer> = await acting.act([click('#go')], { timeoutMs: 4_000 })
  assert.equal(arriving, true)
  // A wait that goes on beside the answer would write its line after a second.
  await sleep(1_500)
  assert.ok(!log().includes('a page was not restored in time'), log())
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
    ['in the time in which the page is watched', { after: 300, page: 6_700, script: 4_500, limits: { reactMs: 500, submitMs: 4_000 } }],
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
    // How long each wait for a page may last. A click needs up to a second and a half on a slow computer, so the call
    // has more time than it needs, and the test looks at the limit of the wait and not at what the clock leaves over.
    const settles = t.mock.method(Happenings.prototype, 'settle')
    const calling = acting.act([click('#go'), click('p')], { timeoutMs: 7_500 })
    await acting.answer(await acting.question(), true)
    assert.deepEqual((await calling).results.map(({ submitted }) => submitted), [true, undefined])
    assert.equal(acting.site.posts.length, 1)
    // A wait that was cut by the time of the call would be shorter than the others.
    const waits = settles.mock.calls.map(({ arguments: [, limits] }) => limits.arriveMs)
    assert.ok(waits.length >= 2 && new Set(waits).size === 1, waits.join())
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

/**
 * Puts a closed shadow root with this content into the element `host` of the frame in the middle of a wait and sends its
 * form `f` once the engine has found the root. The user has to be asked about it.
 */
async function comesInWait(acting: Acting, frame: Frame, content: string, count: number): Promise<void> {
  const main = acting.page.mainFrame()
  const evaluate = main.evaluate.bind(main) as (work: unknown, argument?: unknown) => Promise<unknown>
  const evaluateAll = frame.$$eval.bind(frame) as (selector: string, work: unknown, argument?: unknown) => Promise<unknown>
  const { promise: waits, resolve: isWaiting } = Promise.withResolvers<void>()
  const { promise: found, resolve: hasFound } = Promise.withResolvers<void>()
  // The first look for a held form comes when the engine has searched everywhere before the wait.
  main.evaluate = (async (work: unknown, argument?: unknown) => {
    const answer = await evaluate(work, argument)
    if (Array.isArray(argument) && argument[1] === 'holds') isWaiting()
    return answer
  }) as Frame['evaluate']
  // This puts the guard into closed shadow roots and returns how many forms it knows.
  frame.$$eval = (async (selector: string, work: unknown, argument?: unknown) => {
    const known = await evaluateAll(selector, work, argument)
    if (Number(known) >= count) hasFound()
    return known
  }) as Frame['$$eval']
  const asked = isAskedAndNotSent(acting, [wait(15_000)])
  await waits
  await frame.evaluate(`globalThis.root = document.getElementById('host').attachShadow({ mode: 'closed' }); root.innerHTML = ${JSON.stringify(content)}`)
  await Promise.race([found, sleep(5_000)])
  await frame.evaluate(`root.getElementById('f').requestSubmit()`)
  await asked
}

test('a form is held when more than a hundred come at once in a closed shadow root', async (t) => {
  const acting = await start(t)
  const page = await acting.open(given('<div id="host"></div>'))
  await comesInWait(acting, page.mainFrame(), '<form></form>'.repeat(120) + FORM, 121)
})

test('a form in a closed shadow root in a frame of another site is held', async (t) => {
  const acting = await start(t)
  const address = acting.site.url.replace('127.0.0.1', 'localhost') + given('<div id="host"></div>')
  const page = await acting.open(given(`<iframe src="${address}"></iframe>`))
  const frame = await waitFor('the frame', () => page.frames().find((one) => one.url() === address))
  await frame.waitForSelector('#host', { state: 'attached' })
  await comesInWait(acting, frame, FORM, 1)
})

/** Sends its form this long after it has come. */
const sendsAfter = (ms: number): string => `${FORM}<script>setTimeout(() => document.forms[0].requestSubmit(), ${ms})</script>`
/** The page whose button sends a form to `/late`. The site knows nothing of that one. */
const sendsLate = (more = ''): string => scripted(`<form id="f" method="post" action="/late"><input name="t" value="1"></form>${GO}`, onGo(`by('f').requestSubmit(); ${more}`))
/** The call ends soon after its last action, also when the tab is on its way. */
const SHORT: Partial<Limits> = { arriveMs: 300, readyMs: 800 }
const isAt = (page: Page, path: string): Promise<boolean> => waitFor(`the page ${path}`, () => page.url().endsWith(path))
/** Clicks. The call ends while the tab is on its way and its answer has the address of the page before. */
async function endsOnTheWay(acting: Acting): Promise<void> {
  const { arriving, url }: ActionsAnswer = await acting.act([click('#go')])
  assert.equal(arriving, true)
  assert.match(url, /\/given\?/)
}
/** How long the next call on the tab takes, with the time that it waits for the one before. */
async function nextTakes(acting: Acting): Promise<number> {
  const began = performance.now()
  await acting.act([wait(1)])
  return performance.now() - began
}

for (const ms of [0, 100, 400]) {
  test(`a page that comes at the end of a call after a yes sends no form of its own ${ms} ms later`, async (t) => {
    const acting = await start(t)
    const page = await acting.open(sendsLate())
    await answersLate(page, '/late', 3_000, ms === 0 ? SENDS : sendsAfter(ms))
    const calling = acting.act([click('#go')], { timeoutMs: 5_000 })
    await acting.answer(await acting.question(), true)
    assert.equal((await calling).results[0]?.submitted, true)
    await isAt(page, '/late')
    await sleep(1_500)
    assert.deepEqual([acting.site.posts, acting.questions.length], [[], 1])
  })
}

/** Sends one form 100 ms and another one 1.5 s after it has come. */
const SENDS_TWO = `${FORM}<form method="post" action="/posted"><input name="late" value="1"></form><script>[100, 1500].forEach((ms, n) => setTimeout(() => document.forms[n].requestSubmit(), ms))</script>`

test('the guard stays for a page that comes after the call and is out again a moment later', async (t) => {
  const acting = await start(t, SHORT)
  const page = await acting.open(leads('/late', 0))
  await answersLate(page, '/late', 5_000, SENDS_TWO)
  await endsOnTheWay(acting)
  await waitFor('the second form', () => acting.site.posts.length > 0)
  assert.deepEqual([acting.site.posts.map(({ body }) => body), acting.questions], [['late=1'], []])
})

test('a page that changes its own address while the answer to a form is on its way does not end the guard', async (t) => {
  const acting = await start(t)
  const page = await acting.open(sendsLate(`setTimeout(() => history.pushState(null, '', '#x'), 1500)`))
  await answersLate(page, '/late', 3_000, sendsAfter(100))
  const calling = acting.agent.call('POST', `/tabs/${acting.tabId}/actions`, { body: { actions: [click('#go')], timeoutMs: 5_500 } })
  await acting.answer(await acting.question(), true)
  // When the page comes in time, the user is asked about its form.
  const second = acting.question(1).then((question) => acting.answer(question, false), () => {})
  const { status } = await calling
  await isAt(page, '/late')
  await sleep(1_000)
  t.diagnostic(`${status}, ${acting.questions.length} questions`)
  assert.deepEqual(acting.site.posts, [])
  assert.equal(status, acting.questions.length === 1 ? 200 : 403)
  if (acting.questions.length > 1) await second
})

test('a page that comes shortly before the guard has to go gets its whole half second', async (t) => {
  const stayMs = 1_500
  const acting = await start(t, { ...SHORT, stayMs })
  const page = await acting.open(leads('/late', 0))
  const { promise: released, resolve: release } = Promise.withResolvers<void>()
  await page.route('**/late', async (route) => {
    await released
    await route.fulfill({ contentType: 'text/html', body: `<!doctype html><body>${sendsAfter(350)}` })
  })
  await endsOnTheWay(acting)
  await sleep(stayMs - 300)
  release()
  await isAt(page, '/late')
  await sleep(1_500)
  assert.deepEqual([acting.site.posts, acting.questions], [[], []])
})

test('the guard stays when a tab changes its way after the call', async (t) => {
  const again = `location = '/last'`
  // In the rows with a pause it is at least a second away from the time that the guard stays after the end of a way.
  const rows: Array<[string, { script: string; submitMs?: number; isSent?: boolean }]> = [
    ['it stops and goes on a moment later', { script: `stop(); setTimeout(() => { ${again} }, 1500)` }],
    ['it goes to another page at once', { script: again }],
    ['a script clicks a link', { script: `document.getElementById('link').click()` }],
    ['it changes its way 20 times', { script: `let n = 0; const id = setInterval(() => { if (++n <= 20) location = '/silent?' + n; else { clearInterval(id); ${again} } }, 100)` }],
    ['it stops and goes on when the guard is out', { script: `stop(); setTimeout(() => { ${again} }, 3000)`, submitMs: 1_000, isSent: true }],
  ]
  for (const [what, { script, submitMs = 3_000, isSent = false }] of rows) {
    await t.test(what, async (t) => {
      const acting = await start(t, { ...SHORT, submitMs, stayMs: 10_000 })
      // Nobody can run a script in a page that waits for the next one, so the page asks when to go on.
      const page = await acting.open(scripted(`${GO}<a id="link" href="/last">Last</a>`, onGo(`location = '/silent'; fetch('/ended').then(() => { ${script} })`)))
      const { promise: ended, resolve: end } = Promise.withResolvers<void>()
      await page.route('**/ended', async (route) => {
        await ended
        await route.fulfill({ body: '' })
      })
      await answersLate(page, '/last', 1_000, SENDS)
      await endsOnTheWay(acting)
      const answered = page.waitForResponse('**/last')
      end()
      await answered
      // Longer than the guard stays, because a form that it has held must not go out after it either.
      await sleep(submitMs + 1_500)
      assert.deepEqual([acting.site.posts.length, acting.questions.length, new URL(page.url()).pathname], isSent ? [1, 0, '/posted'] : [0, 0, '/last'])
    })
  }
})

test('the half second of a page that comes after the call begins when its content is there', async (t) => {
  const submitMs = 1_000
  const busy = 'const busy = (ms) => { const end = Date.now() + ms; while (Date.now() < end); };'
  // Two tasks that wait already when the answer of the next page is there. The browser tells of that page after the first.
  const works = `${busy} const { port1, port2 } = new MessageChannel(); let n = 0; port1.onmessage = () => busy(n++ === 0 ? 1000 : ${submitMs + 1_500}); setTimeout(() => { port2.postMessage(0); port2.postMessage(0) }, 50)`
  const rows: Array<[string, { script: string; last: string; slowMs?: number }]> = [
    ['work of the page before runs first', { script: `location = '/last'; ${works}`, last: sendsAfter(100) }],
    ['a script of the page takes long to come', { script: `location = '/last'`, last: `<script src="/slow.js"></script>${SENDS}`, slowMs: submitMs + 1_500 }],
  ]
  for (const [what, { script, last, slowMs }] of rows) {
    await t.test(what, async (t) => {
      const acting = await start(t, { ...SHORT, submitMs, stayMs: 10_000 })
      const page = await acting.open(scripted(GO, onGo(`location = '/silent'; fetch('/ended').then(() => { ${script} })`)))
      const { promise: ended, resolve: end } = Promise.withResolvers<void>()
      await page.route('**/ended', async (route) => {
        await ended
        await route.fulfill({ body: '' })
      })
      if (slowMs) await answersLate(page, '/slow.js', slowMs)
      await answersLate(page, '/last', 300, last)
      await endsOnTheWay(acting)
      const answered = page.waitForResponse('**/last')
      end()
      await answered
      await page.waitForEvent('domcontentloaded')
      await sleep(submitMs + 1_500)
      assert.deepEqual([acting.site.posts.length, acting.questions.length, new URL(page.url()).pathname], [0, 0, '/last'])
    })
  }
})

test('the guard leaves half a second after the content of a page that came after the call', async (t) => {
  // The form comes 1.5 s after the guard has left and long before the time at which it leaves in any case.
  const acting = await start(t, { ...SHORT, submitMs: 1_000, stayMs: 10_000 })
  const page = await acting.open(leads('/late', 0))
  const { promise: released, resolve: release } = Promise.withResolvers<void>()
  await page.route('**/late', async (route) => {
    await released
    await route.fulfill({ contentType: 'text/html', body: `<!doctype html><body>${sendsAfter(2_500)}` })
  })
  await endsOnTheWay(acting)
  const loaded = page.waitForEvent('domcontentloaded')
  release()
  await loaded
  await sleep(4_000)
  assert.deepEqual([acting.site.posts.length, acting.questions.length], [1, 0])
})

test('a page that still loads and goes to an address without a page keeps the guard for half a second more', async (t) => {
  const submitMs = 1_000
  const acting = await start(t, { ...SHORT, submitMs, stayMs: 10_000 })
  const page = await acting.open(scripted(GO, onGo(`location = '/silent'; fetch('/ended').then(() => { location = '/last' })`)))
  const { promise: ended, resolve: end } = Promise.withResolvers<void>()
  await page.route('**/ended', async (route) => {
    await ended
    await route.fulfill({ body: '' })
  })
  await page.route('**/nothing', (route) => route.fulfill({ status: 204 }))
  // Its answer never comes, so the content of the page is not there when the way to the other address ends.
  await page.route('**/never.js', () => {})
  const forms = `${FORM}<form method="post" action="/posted"><input name="late" value="1"></form>`
  const script = `location = '/nothing'; [100, 2500].forEach((ms, n) => setTimeout(() => document.forms[n].requestSubmit(), ms))`
  await answersLate(page, '/last', 300, `${forms}<script>${script}</script><script src="/never.js"></script>`)
  await endsOnTheWay(acting)
  const failed = page.waitForEvent('requestfailed', (request) => request.url().endsWith('/nothing'))
  end()
  await failed
  await sleep(4_000)
  // The second form takes the tab to the answer of the site.
  assert.deepEqual([acting.site.posts.map(({ body }) => body), acting.questions.length, new URL(page.url()).pathname], [['late=1'], 0, '/posted'])
})

test('the next call waits for the guard of the one before and then asks about the form of the page', async (t) => {
  const acting = await start(t, SHORT)
  const page = await acting.open(leads('/late', 0))
  await answersLate(page, '/late', 5_000, SENDS_TWO)
  await endsOnTheWay(acting)
  const next = acting.act([wait(2_500)])
  // The first form is not one of this call.
  const question = await acting.question()
  assert.deepEqual((question.summary as { fields: Array<{ name: string }> }).fields.map(({ name }) => name), ['late'])
  await acting.answer(question, true)
  assert.equal((await next).results[0]?.submitted, true)
  assert.deepEqual([acting.site.posts.map(({ body }) => body), acting.questions.length], [['late=1'], 1])
})

test('a next call with less time than the guard stays ends with a timeout and leaves the tab open', async (t) => {
  const acting = await start(t, SHORT)
  await acting.open(leads('/silent', 0))
  await endsOnTheWay(acting)
  await acting.fails(504, 'timeout', [wait(1)], { timeoutMs: 1_000 })
  assert.ok((await acting.agent.tabs('work')).some(({ id }) => id === acting.tabId))
})

test('the next call on a tab that goes on to itself without end gets page_changed', async (t) => {
  const log = captureLog(t)
  // The guard of a call stays only shortly, so the next one begins soon.
  const acting = await start(t, { stayMs: 500 })
  // The first script of the page loads it again, so no document of it stays long enough to take the guard.
  const again = given(`<script>location = location.href.replace(/&n=.*/, '') + '&n=' + Math.random()</script>`)
  await acting.open(scripted(GO, onGo(`location = ${JSON.stringify(again)}`)))
  await acting.act([click('#go')])
  const calls: string[] = []
  // A call that finds the tab on its way needs no guard in the page and ends well. Then the next one is looked at.
  const refused = await waitFor('a call that the page does not let begin', async () => {
    const began = performance.now()
    const answer = await acting.agent.call('POST', `/tabs/${acting.tabId}/actions`, { body: { actions: [wait(1)], timeoutMs: 30_000 } })
    calls.push(`${answer.status} after ${Math.round(performance.now() - began)} ms`)
    return answer.status === 200 ? null : answer
  }, 60_000)
  t.diagnostic(calls.join(', '))
  assertError(refused, 409, 'page_changed')
  assert.equal((refused.body as { error: { tabId?: string } }).error.tabId, acting.tabId)
  assert.ok((await acting.agent.tabs('work')).some(({ id }) => id === acting.tabId))
  assert.ok(!log().includes('an action failed'))
})

test('a call in a profile that does not ask says that the tab is on its way and the next one does not wait', async (t) => {
  // A page that waits for the next one does not answer, so the next call takes some seconds of its own.
  const acting = await start(t, { ...SHORT, stayMs: 20_000 })
  await acting.engine.ok({ type: 'profiles.update', profileId: acting.profileId, askBeforeSubmit: false })
  await acting.open(leads('/silent', 0))
  await endsOnTheWay(acting)
  const took = await nextTakes(acting)
  t.diagnostic(`${Math.round(took)} ms`)
  assert.ok(took < 15_000, `${took} ms`)
})

test('the answer to a form call says that the tab is on its way', async (t) => {
  const acting = await start(t, SHORT)
  await acting.engine.ok({ type: 'profiles.update', profileId: acting.profileId, askBeforeSubmit: false })
  await acting.open(given(`<form method="post" action="/slow?ms=20000"><input id="t" name="t"><button>Send</button></form>`))
  const { submitted, arriving, url } = await acting.form({ fields: [{ selector: '#t', value: '1' }], submit: true })
  assert.deepEqual([submitted, arriving], [true, true])
  assert.match(url, /\/given\?/)
})

test('a tab that has come to rest is not on its way and the next call starts at once', async (t) => {
  const acting = await start(t)
  for (const [what, script] of [
    ['a page', `location = '/'`],
    ['a download', `location = '/files/slow.bin'`],
    ['an answer without a page', `location = '/no-content'`],
    ['a place in the page', `location.hash = 'x'`],
    ['a new address of the page', `history.pushState(null, '', '#x')`],
  ] as const) {
    await t.test(what, async (t) => {
      await acting.openNext(scripted(GO, onGo(script)))
      const answer = await acting.act([click('#go')])
      assert.equal('arriving' in answer, false)
      const took = await nextTakes(acting)
      t.diagnostic(`${Math.round(took)} ms`)
      assert.ok(took < 3_000, `${took} ms`)
    })
  }
})

test('a page to which another one comes while its content is waited for gets no second wait', async (t) => {
  const acting = await start(t)
  // The script that never comes holds up the content. The page that comes in its place has its content at once and leads
  // to one that goes on to itself all the time.
  const page = await acting.open(leads('/late', 50))
  await answersLate(page, '/late', 0, `<script>setTimeout(() => { location = '/next' }, 2500)</script><script src="/silent"></script>`)
  await answersLate(page, '/next', 0, `<script>addEventListener('DOMContentLoaded', () => setTimeout(() => { location = '/restless' }, 100))</script>`)
  const began = performance.now()
  await acting.act([click('#go')])
  const took = performance.now() - began
  t.diagnostic(`${Math.round(took)} ms`)
  assert.ok(took < 6_000, `${took} ms`)
})

test('a restless tab is watched for a moment after its half second', async (t) => {
  // The first page leaves a second after it counts as quiet and its content is still held up then. The second one
  // leaves 1.5 s after its half second and 1.5 s before the watch is over.
  const acting = await start(t, { reactMs: 3_000, arriveMs: 10_000 })
  const page = await acting.open(leads('/first', 50))
  await answersLate(page, '/first', 0, `<script>setTimeout(() => { location = '/second' }, 4000)</script><script src="/silent"></script>`)
  await answersLate(page, '/second', 0, `<script>setTimeout(() => { location = '/third' }, 2000)</script>`)
  await answersLate(page, '/third', 0, SENDS)
  await isAskedAndSent(acting, [click('#go')])
})

test('a page whose content comes right after the first wait and that then goes on to a page with a form gets a second wait', async (t) => {
  // The tab has to leave while the page is watched and the page with the form has to come after that. It leaves at
  // once: the engine watches for a tenth of a second and a slow computer is late with a timer of 50 ms.
  const acting = await start(t, { arriveMs: 2_500, submitMs: 1_000 })
  const page = await acting.open(leads('/first', 0))
  await answersLate(page, '/first', 0, '<script src="/on.js"></script>')
  const { promise: released, resolve: release } = Promise.withResolvers<void>()
  await page.route('**/on.js', async (route) => {
    await released
    await route.fulfill({ contentType: 'text/javascript', body: `addEventListener('DOMContentLoaded', () => { location = '/late' })` })
  })
  await answersLate(page, '/late', 2_000, SENDS)
  let hasWaited = false
  const waitForLoadState = page.waitForLoadState.bind(page)
  page.waitForLoadState = async (state, options) => {
    try {
      await waitForLoadState(state, options)
    } catch (error) {
      hasWaited = true
      release()
      throw error
    }
  }
  await isAskedAndSent(acting, [click('#go')])
  assert.ok(hasWaited)
})

for (const [what, move, call] of [
  ['leaves', 'leaves', (acting: Acting) => acting.act([click('#go')])],
  ['leaves in a form call', 'leaves', (acting: Acting) => acting.form({ fields: [{ selector: '#t', value: '2' }], submit: false })],
  ['gets its next page', 'comes', (acting: Acting) => acting.act([click('#go')])],
] as const) {
  test(`the address in the answer fits to what it says about the way of a tab that ${what} in the last look of the call`, async (t) => {
    const acting = await start(t, SHORT)
    const page = await acting.open(scripted(FORM + GO, onGo('')))
    const { promise: released, resolve: release } = Promise.withResolvers<void>()
    await page.route('**/late', async (route) => {
      await released
      await route.fulfill({ contentType: 'text/html', body: '<!doctype html><body>Late' })
    })
    const evaluate = page.evaluate.bind(page) as (work: unknown, argument?: unknown) => Promise<unknown>
    let hasMoved = false
    page.evaluate = (async (work: unknown, argument?: unknown) => {
      // Only the look at the end of a call reads the status of the page.
      if (hasMoved || typeof work !== 'string' || !work.includes('responseStatus')) return evaluate(work, argument)
      hasMoved = true
      if (move === 'comes') {
        // The way begins in the look, because a call does not look at a tab that is on its way already.
        await evaluate(`void setTimeout(() => { location = '/late' })`)
        release()
        await isAt(page, '/late')
        return evaluate(work, argument)
      }
      // A page that is on its way to the next one does not answer.
      const answer = await evaluate(work, argument)
      const leaving = page.waitForRequest('**/late')
      await evaluate(`void setTimeout(() => { location = '/late' })`)
      await leaving
      return answer
    }) as Page['evaluate']
    const { url, arriving }: Pick<ActionsAnswer, 'url' | 'arriving'> = await call(acting)
    assert.ok(hasMoved)
    assert.deepEqual([new URL(url).pathname, arriving], move === 'comes' ? ['/late', undefined] : ['/given', true])
    release()
  })
}

test('a page that comes after the call in a tab that the call has opened sends no form of its own', async (t) => {
  const acting = await start(t)
  const opener = await acting.open(scripted(GO, onGo(`open(${JSON.stringify(given('Opened'))})`)))
  const calling = acting.act([click('#go'), { type: 'wait', selector: '#ready' }])
  await acting.otherTabs(1)
  const { page } = acting
  assert.notEqual(page, opener)
  const { promise: released, resolve: release } = Promise.withResolvers<void>()
  await page.route('**/late', async (route) => {
    await released
    const body = `${FORM}<form method="post" action="/posted"><input name="late" value="1"></form><script>document.forms[0].requestSubmit(); setTimeout(() => document.forms[1].requestSubmit(), 100)</script>`
    await route.fulfill({ contentType: 'text/html', body: `<!doctype html><body>${body}` })
  })
  const leaving = page.waitForRequest('**/late')
  await page.evaluate(`void setTimeout(() => { location = '/late' })`)
  await leaving
  await opener.evaluate(`document.body.insertAdjacentHTML('beforeend', '<p id="ready">Ready</p>')`)
  await calling
  release()
  await isAt(page, '/late')
  await sleep(1_500)
  assert.deepEqual([acting.site.posts, acting.questions], [[], []])
})

test('the half second of a page that comes after the call in a tab that the call has opened begins when its content is there', async (t) => {
  const submitMs = 1_000
  const acting = await start(t, { ...SHORT, submitMs, stayMs: 10_000 })
  const opener = await acting.open(scripted(GO, onGo(`open(${JSON.stringify(given('Opened'))}, '_blank', 'noopener')`)))
  const calling = acting.act([click('#go'), { type: 'wait', selector: '#ready' }])
  await acting.otherTabs(1)
  const { page } = acting
  assert.notEqual(page, opener)
  const { promise: released, resolve: release } = Promise.withResolvers<void>()
  await page.route('**/late', async (route) => {
    await released
    await route.fulfill({ contentType: 'text/html', body: `<!doctype html><body><script src="/slow.js"></script>${SENDS}` })
  })
  await answersLate(page, '/slow.js', submitMs + 1_500)
  const leaving = page.waitForRequest('**/late')
  await page.evaluate(`void setTimeout(() => { location = '/late' })`)
  await leaving
  await opener.evaluate(`document.body.insertAdjacentHTML('beforeend', '<p id="ready">Ready</p>')`)
  await calling
  const loaded = page.waitForEvent('domcontentloaded')
  release()
  await loaded
  await sleep(submitMs + 1_500)
  assert.deepEqual([acting.site.posts.length, acting.questions.length, new URL(page.url()).pathname], [0, 0, '/late'])
})

test('the guard stays when a tab that the call has opened stops its way and goes on after the call', async (t) => {
  // The way ends 500 ms before the call has watched its page for long enough. The next one begins 500 ms after the answer,
  // so about 3 s before the guard may leave.
  const submitMs = 4_000
  const acting = await start(t, { ...SHORT, submitMs, stayMs: 10_000 })
  const opener = await acting.open(scripted(GO, onGo(`open(${JSON.stringify(given('Opened'))})`)))
  const calling = acting.act([click('#go'), { type: 'wait', selector: '#ready' }])
  await acting.otherTabs(1)
  const { page } = acting
  assert.notEqual(page, opener)
  const { promise: ended, resolve: end } = Promise.withResolvers<void>()
  await page.route('**/ended', async (route) => {
    await ended
    await route.fulfill({ body: '' })
  })
  await answersLate(page, '/last', 1_000, SENDS)
  const leaving = page.waitForRequest('**/silent')
  await page.evaluate(`void setTimeout(() => { location = '/silent'; fetch('/ended').then(() => stop()) })`)
  await leaving
  await opener.evaluate(`document.body.insertAdjacentHTML('beforeend', '<p id="ready">Ready</p>')`)
  await sleep(submitMs - 500)
  const stopped = page.waitForEvent('requestfailed', (request) => request.url().endsWith('/silent'))
  end()
  await stopped
  const stoppedAt = performance.now()
  await calling
  t.diagnostic(`the call ended ${Math.round(performance.now() - stoppedAt)} ms after the way`)
  await sleep(500)
  await page.evaluate(`void setTimeout(() => { location = '/last' })`)
  await isAt(page, '/last')
  // Longer than the guard stays, because a form that it has held must not go out after it either.
  await sleep(submitMs + 1_500)
  assert.deepEqual([acting.site.posts.length, acting.questions.length, new URL(page.url()).pathname], [0, 0, '/last'])
})

test('the guard does not stay longer when the client of a call goes away while a page loads', async (t) => {
  // The call still waits for the content of the page when its client goes. The form comes between the moment at which the
  // guard leaves and the one at which it would leave if its time began only after that wait.
  const acting = await start(t, { arriveMs: 7_000, readyMs: 8_000, stayMs: 6_000 })
  const page = await acting.open(leads('/late', 0))
  await page.route('**/never.js', () => {})
  await answersLate(page, '/late', 0, `${sendsAfter(10_500)}<script src="/never.js"></script>`)
  const client = new AbortController()
  const gone = assert.rejects(acting.agent.call('POST', `/tabs/${acting.tabId}/actions`, { body: { actions: [click('#go')] }, signal: client.signal }))
  await isAt(page, '/late')
  await sleep(500)
  client.abort()
  await gone
  await sleep(11_000)
  assert.deepEqual([acting.site.posts.length, acting.questions.length], [1, 0])
})
