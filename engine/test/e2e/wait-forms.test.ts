import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Frame } from 'patchright'
import { DEFAULT_LIMITS } from '../../src/limits.ts'
import type { Limits } from '../../src/limits.ts'
import type { Acting } from '../helpers/acting.ts'
import { startActing } from '../helpers/acting.ts'
import type { Page } from '../helpers/user.ts'
import { waitFor } from '../helpers/wait.ts'
import { given } from '../site/server.ts'

const { reactMs, submitMs } = DEFAULT_LIMITS
const start = (t: TestContext, limits: Partial<Limits> = {}): Promise<Acting> => startActing(t, { reactMs, submitMs, ...limits })
const GO = { type: 'click', selector: '#go' }
const SIGN = `document.title = 'Just a moment...'`
/** A page with a button that does this. */
const onGo = (script: string, html = ''): string => given(`<button id="go" type="button">Go</button>${html}<script>document.getElementById('go').onclick = () => { ${script} }</script>`)
/** The button takes the tab to this page after `ms`. */
const leads = (to: string, ms: number): string => onGo(`setTimeout(() => { location.href = ${JSON.stringify(to)} }, ${ms})`)
const FORM = '<form method="post" action="/posted"><input name="a" value="1"></form>'

type Evaluate = (work: unknown, argument?: unknown) => Promise<unknown>

const ARRIVED = given('<p>Arrived</p>')
/** Sends its form in its first script. */
const SENDING = `${FORM}<script>document.forms[0].requestSubmit()</script>`
const SENDS = given(SENDING)
const WAIT = { type: 'wait', text: 'Arrived' }
/** The same server under the name of another site. */
const otherSite = ({ site }: Acting): string => site.url.replace('127.0.0.1', 'localhost')
/** The site gets each form that is posted and answers the first ones with these pages. */
async function answersWith(page: Page, bodies: string[]): Promise<void> {
  const left = [...bodies]
  await page.route('**/posted', async (route) => {
    const body = left.shift()
    if (body === undefined) return route.continue()
    await route.fetch()
    await route.fulfill({ contentType: 'text/html', body: `<!doctype html><body>${body}` })
  })
}
const goesTo = (address: string): string => `void setTimeout(() => location.replace(${JSON.stringify(address)}), 0)`
/** The questions that were closed without an answer. */
const closed = ({ engine }: Acting): Array<[string, string]> => engine.messages.flatMap((message) => (message.type === 'approval.closed' ? [[message.requestId, message.reason]] : []))

/** Calls this with the name of each function that the engine calls in the frame, when the frame has answered. */
function watchCalls(frame: Frame, answered: (name: unknown) => void): void {
  const evaluate = frame.evaluate.bind(frame) as Evaluate
  frame.evaluate = (async (work: unknown, argument?: unknown) => {
    const answer = await evaluate(work, argument)
    if (Array.isArray(argument)) answered(argument[1])
    return answer
  }) as Frame['evaluate']
}

test('a wait ends with a text that is there also when the page sends a form a moment later', async (t) => {
  const acting = await start(t)
  const between = given(`<p>Between</p>${FORM}<script>setTimeout(() => document.forms[0].requestSubmit(), 100)</script>`)
  // Spread over the time between two looks for a held form.
  for (let ms = 700; ms < 1_200; ms += 50) {
    await t.test(`the page comes ${ms} ms after the click`, async () => {
      const [asked, posts] = [acting.questions.length, acting.site.posts.length]
      await acting.openNext(leads(between, ms))
      const calling = acting.act([GO, { type: 'wait', text: 'Between' }], { timeoutMs: 12_000 })
      await acting.answer(await acting.question(asked), true)
      const { results } = await calling
      await sleep(100)
      assert.deepEqual([results.map(({ submitted }) => submitted), acting.questions.length, acting.site.posts.length], [[undefined, true], asked + 1, posts + 1])
    })
  }
})

test('a wait ends with an element that is there also when the page sends a form with it', async (t) => {
  const acting = await start(t)
  const page = await acting.open(onGo('', FORM))
  const frame = page.mainFrame()
  const evaluate = frame.evaluate.bind(frame) as Evaluate
  let hasLooked = false
  let isSent = false
  // The element and the form come after a look for the element and before the look for a held form that follows it.
  frame.evaluate = (async (work: unknown, argument?: unknown) => {
    if (String(work).includes('#between')) hasLooked = true
    if (hasLooked && !isSent && Array.isArray(argument) && argument[1] === 'holds') {
      isSent = true
      await evaluate(`document.body.insertAdjacentHTML('beforeend', '<p id="between">Between</p>'); document.forms[0].requestSubmit()`)
    }
    return evaluate(work, argument)
  }) as Frame['evaluate']
  const calling = acting.act([GO, { type: 'wait', selector: '#between' }], { timeoutMs: 12_000 })
  await acting.answer(await acting.question(), true)
  const { results } = await calling
  assert.ok(isSent)
  assert.deepEqual([results.map(({ submitted }) => submitted), acting.questions.length, acting.site.posts.length], [[undefined, true], 1, 1])
})

test('only the time that the user takes is added to a wait', async (t) => {
  await t.test('all of it', async (t) => {
    const acting = await start(t)
    // The answer to the form shows the text 1.5 seconds later.
    const late = `<form action="/given"><input name="body" value="<script>setTimeout(() => document.body.append('Arrived'), 1500)&lt;/script>"></form><script>document.forms[0].requestSubmit()</script>`
    await acting.open(leads(given(late), 600))
    const calling = acting.act([GO, { type: 'wait', text: 'Arrived' }], { timeoutMs: 6_000 })
    const question = await acting.question()
    await sleep(6_000)
    await acting.answer(question, true)
    assert.deepEqual((await calling).results.map(({ submitted }) => submitted), [undefined, true])
  })
  await t.test('nothing else', async (t) => {
    // What the engine does before and after the question takes 6 seconds, more than the wait has left.
    const acting = await start(t, { reactMs: 3_000, waitMs: 5_000 })
    await acting.open(onGo('setTimeout(() => document.forms[0].requestSubmit(), 4500)', '<iframe name="inside"></iframe><form method="post" action="/posted" target="inside"></form>'))
    const failed = acting.fails(504, 'timeout', [GO, { type: 'wait', text: 'Never' }])
    await acting.answer(await acting.question(), true)
    const answered = performance.now()
    await failed
    const took = performance.now() - answered
    t.diagnostic(`${Math.round(took)} ms after the answer`)
    assert.ok(took < 5_000, `${took} ms`)
  })
})

test('the question in a wait shows the form as it is when the page has loaded', async (t) => {
  const acting = await start(t)
  // The script holds up the rest of the page, which has another field.
  const page = given(`<form id="f" method="post" action="/posted"><input name="early" value="1"></form><script>document.forms[0].requestSubmit()</script><script src="/slow?ms=2000"></script><input form="f" name="late" value="2">`)
  await acting.open(leads(page, 1_000))
  const calling = acting.act([GO, { type: 'wait', text: 'Posted' }])
  const question = await acting.question()
  assert.deepEqual((question.summary as { fields: Array<{ name: string }> }).fields.map(({ name }) => name), ['early', 'late'])
  await acting.answer(question, true)
  await calling
  assert.equal(acting.site.posts.length, 1)
})

test('the time of a challenge that a held form leads to is not a part of a wait', async (t) => {
  // The look for a held form comes before the next one for a challenge.
  const acting = await start(t, { waitMs: 5_000, challengeLookMs: 3_000, challengeGraceMs: 400, challengeMs: 30_000 })
  const second = `<script>${SIGN}</script>`
  const first = given(`<form action="/given"><input name="body" value="${second.replaceAll('<', '&lt;')}"></form><script>${SIGN}; document.forms[0].requestSubmit()</script>`)
  const page = await acting.open(leads(first, 1_000))
  const calling = acting.act([GO, { type: 'wait', text: 'Cleared' }])
  await waitFor('the tab to go to the user', () => acting.engine.state.attention.length > 0)
  await sleep(5_000)
  await page.evaluate(`document.title = 'In'`)
  await waitFor('the end of the challenge', () => acting.engine.state.attention.length === 0)
  await sleep(1_000)
  await page.evaluate(`document.body.append('Cleared')`)
  await calling
  assert.deepEqual(acting.questions, [])
})

test('a wait ends by itself when the page does not say whether it holds a form', async (t) => {
  const acting = await start(t, { waitMs: 3_000 })
  await acting.open(leads(given('<img src="/silent"><script>setTimeout(() => { for (;;); }, 1500)</script>'), 0))
  const { message } = await acting.fails(504, 'timeout', [GO, { type: 'wait', for: 'load' }], { timeoutMs: 20_000 })
  assert.match(message, /still loading/)
})

test('the last action waits for the rest of a page that has come in the half second after it', async (t) => {
  const acting = await start(t)
  await acting.open(leads(given(`<script src="/slow?ms=1500"></script>${FORM}<script>document.forms[0].requestSubmit()</script>`), 200))
  const denied = acting.fails(403, 'approval_denied', [GO])
  await acting.answer(await acting.question(), false)
  await denied
  assert.deepEqual(acting.site.posts, [])
})

test('a wait looks for a held form about twice a second', async (t) => {
  const acting = await start(t)
  const page = await acting.open(given('<iframe src="/"></iframe>'.repeat(10)))
  const frames = page.frames()
  assert.equal(frames.length, 11)
  let looks = 0
  for (const frame of frames) watchCalls(frame, (name) => void (name === 'holds' && looks++))
  await page.evaluate(`void setTimeout(() => document.body.insertAdjacentHTML('beforeend', '<p id="late">Late</p>'), 3000)`)
  const begin = performance.now()
  await acting.act([{ type: 'wait', selector: '#late' }])
  const took = performance.now() - begin
  t.diagnostic(`${looks} looks in ${Math.round(took)} ms`)
  // One at the beginning and one at the end of the action come on top.
  assert.ok(looks > 0 && looks <= frames.length * (took / 500 + 2), `${looks} looks in ${took} ms`)
})

test('a question in a wait is taken back when its form is gone and the wait goes on', async (t) => {
  const acting = await start(t)
  const site = otherSite(acting)
  const inFrame = onGo(`setTimeout(() => { frames[0].location = ${JSON.stringify(site + SENDS)} }, 1000)`, `<iframe src="${site}/"></iframe>`)
  const inside = (page: Page): Frame => {
    const frame = page.frames()[1]
    assert.ok(frame)
    return frame
  }
  const shows = `document.body.append('Arrived')`
  const rows: Array<[string, string, (page: Page) => Promise<unknown>]> = [
    ['the page goes on by itself', leads(SENDS, 1_000), (page) => page.evaluate(goesTo(ARRIVED))],
    ['a frame of another site goes on by itself', inFrame, (page) => inside(page).evaluate(goesTo(ARRIVED))],
    ['the page takes the frame away', inFrame, (page) => page.evaluate(`document.querySelector('iframe').remove(); ${shows}`)],
    ['the page takes the form away', leads(SENDS, 1_000), (page) => page.evaluate(`document.forms[0].remove(); ${shows}`)],
  ]
  for (const [what, address, goOn] of rows) {
    await t.test(what, async () => {
      const [asked, ended] = [acting.questions.length, closed(acting).length]
      const page = await acting.openNext(address)
      const calling = acting.act([GO, WAIT], { timeoutMs: 9_000 })
      const { requestId } = await acting.question(asked)
      await sleep(1_000)
      assert.equal(closed(acting).length, ended)
      await goOn(page)
      assert.deepEqual((await calling).results.map(({ submitted }) => submitted), [undefined, undefined])
      assert.deepEqual([acting.questions.length, closed(acting).slice(ended), acting.site.posts], [asked + 1, [[requestId, 'stale']], []])
    })
  }
})

test('a question in a wait is taken back when the tab of its form is closed', async (t) => {
  const acting = await start(t)
  const page = await acting.open(onGo(`open('/')`))
  const calling = acting.act([GO, WAIT], { timeoutMs: 12_000 })
  const tab = await waitFor('the tab', () => page.context().pages().find((one) => one !== page && one.url() === `${acting.site.url}/`))
  await sleep(1_500)
  await tab.evaluate(goesTo(SENDS))
  const { requestId } = await acting.question()
  await tab.close()
  await waitFor('the end of the question', () => closed(acting).length > 0)
  await page.evaluate(`document.body.append('Arrived')`)
  await calling
  assert.deepEqual([acting.questions.length, closed(acting), acting.site.posts], [1, [[requestId, 'stale']], []])
})

test('a no in a wait counts when it comes before the page goes on', async (t) => {
  const acting = await start(t)
  const page = await acting.open(leads(SENDS, 1_000))
  const denied = acting.fails(403, 'approval_denied', [GO, WAIT])
  await acting.answer(await acting.question(), false)
  await page.evaluate(goesTo(ARRIVED))
  await denied
  assert.deepEqual([acting.questions.length, closed(acting), acting.site.posts], [1, [], []])
})

test('a yes in a wait for a form that is gone by then ends the call', async (t) => {
  const acting = await start(t)
  const page = await acting.open(leads(SENDS, 1_000))
  const frame = page.mainFrame()
  const evaluate = frame.evaluate.bind(frame) as Evaluate
  // The page does not say that the form is gone.
  frame.evaluate = ((work: unknown, argument?: unknown) => (Array.isArray(argument) && argument[1] === 'asks' ? new Promise(() => {}) : evaluate(work, argument))) as Frame['evaluate']
  const failed = acting.fails(409, 'approval_stale', [GO, WAIT])
  const question = await acting.question()
  await page.evaluate(goesTo(ARRIVED))
  await page.waitForURL((url) => url.href.endsWith(ARRIVED))
  await acting.answer(question, true)
  await failed
  assert.deepEqual(acting.site.posts, [])
})

test('a wait goes on when a form is gone before the user could be asked', async (t) => {
  const acting = await start(t)
  await t.test('the page has taken the form away', async () => {
    const page = await acting.openNext(leads(given(`${FORM}<script>document.forms[0].requestSubmit(); document.forms[0].remove(); setTimeout(() => document.body.append('Arrived'), 1500)</script>`), 1_000))
    const taken: string[] = []
    watchCalls(page.mainFrame(), (name) => void (name === 'next' && taken.push(name)))
    await acting.act([GO, WAIT], { timeoutMs: 9_000 })
    assert.equal(taken.length, 1)
  })
  await t.test('the page has gone on', async () => {
    const page = await acting.openNext(leads(SENDS, 1_000))
    const frame = page.mainFrame()
    const evaluate = frame.evaluate.bind(frame) as Evaluate
    let hasGone = false
    frame.evaluate = (async (work: unknown, argument?: unknown) => {
      if (!hasGone && Array.isArray(argument) && argument[1] === 'question') {
        hasGone = true
        await evaluate(goesTo(ARRIVED))
        await page.waitForURL((url) => url.href.endsWith(ARRIVED))
      }
      return evaluate(work, argument)
    }) as Frame['evaluate']
    await acting.act([GO, WAIT], { timeoutMs: 9_000 })
    assert.ok(hasGone)
  })
  assert.deepEqual([acting.questions, acting.site.posts], [[], []])
})

test('a frame that hangs while the user is asked in a wait keeps its question', async (t) => {
  const acting = await start(t)
  const site = otherSite(acting)
  const page = await acting.open(onGo(`setTimeout(() => { frames[0].location = ${JSON.stringify(site + SENDS)} }, 1000)`, `<iframe src="${site}/"></iframe>`))
  const calling = acting.act([GO, { type: 'wait', text: 'Posted' }])
  const question = await acting.question()
  const frame = page.frames()[1]
  assert.ok(frame)
  // Longer than the engine waits for the answer of a frame. The frame still hangs when the user says yes.
  await frame.evaluate(`void setTimeout(() => { for (const end = Date.now() + 4500; Date.now() < end;); }, 0)`)
  await sleep(3_500)
  assert.deepEqual(closed(acting), [])
  await acting.answer(question, true)
  assert.deepEqual((await calling).results.map(({ submitted }) => submitted), [undefined, true])
  assert.deepEqual([acting.questions.length, acting.site.posts.length], [1, 1])
})

test('the question after one that was taken back shows the form as it is when the page has loaded', async (t) => {
  const acting = await start(t)
  const next = given(`<form id="f" method="post" action="/posted"><input name="early" value="1"></form><script>document.forms[0].requestSubmit()</script><script src="/slow?ms=2000"></script><input form="f" name="late" value="2">`)
  const page = await acting.open(leads(SENDS, 1_000))
  const denied = acting.fails(403, 'approval_denied', [GO, WAIT])
  const { requestId } = await acting.question()
  await page.evaluate(goesTo(next))
  const question = await acting.question(1)
  assert.deepEqual((question.summary as { fields: Array<{ name: string }> }).fields.map(({ name }) => name), ['early', 'late'])
  await acting.answer(question, false)
  await denied
  assert.deepEqual([closed(acting), acting.site.posts], [[[requestId, 'stale']], []])
})

test('a wait ends with a text that comes after a question before the user is asked about the next form', async (t) => {
  const acting = await start(t)
  // The text is gone after a yes to the form of this page.
  const last = `${SENDING}<p>Arrived</p>`
  await t.test('after a yes', async () => {
    const page = await acting.openNext(leads(SENDS, 1_000))
    await answersWith(page, [last])
    const calling = acting.act([GO, WAIT, { type: 'wait', text: 'Posted' }], { timeoutMs: 12_000 })
    await acting.answer(await acting.question(), true)
    await acting.answer(await acting.question(1), true)
    assert.deepEqual((await calling).results.map(({ submitted }) => submitted), [undefined, true, undefined])
    assert.deepEqual([acting.questions.length, closed(acting), acting.site.posts.length], [2, [], 2])
  })
  await t.test('after a question that was taken back', async () => {
    const [asked, posts] = [acting.questions.length, acting.site.posts.length]
    const page = await acting.openNext(leads(SENDS, 1_000))
    const calling = acting.act([GO, WAIT, { type: 'wait', text: 'Posted' }], { timeoutMs: 12_000 })
    const { requestId } = await acting.question(asked)
    await page.evaluate(goesTo(given(last)))
    await acting.answer(await acting.question(asked + 1), true)
    assert.deepEqual((await calling).results.map(({ submitted }) => submitted), [undefined, true, undefined])
    assert.deepEqual([acting.questions.length, closed(acting), acting.site.posts.length], [asked + 2, [[requestId, 'stale']], posts + 1])
  })
})

test('a wait ends at its own time when the page sends a form and takes it away again and again', async (t) => {
  const acting = await start(t, { waitMs: 3_000 })
  const add = `document.body.insertAdjacentHTML('beforeend', ${JSON.stringify(FORM)}); const form = document.forms[document.forms.length - 1]; form.requestSubmit()`
  await t.test('at once', async (t) => {
    const page = await acting.openNext(leads(given(`<script>${add}; form.remove()</script>`), 1_000))
    const frame = page.mainFrame()
    const evaluate = frame.evaluate.bind(frame) as Evaluate
    let lost = 0
    // Each time the engine has taken a form that is gone, the page has sent the next one and taken it away.
    frame.evaluate = (async (work: unknown, argument?: unknown) => {
      const answer = await evaluate(work, argument)
      if (Array.isArray(argument) && argument[1] === 'next') {
        lost++
        await evaluate(`{ ${add}; form.remove() }`)
      }
      return answer
    }) as Frame['evaluate']
    const begin = performance.now()
    const { message } = await acting.fails(504, 'timeout', [GO, { type: 'wait', text: 'Never' }], { timeoutMs: 10_000 })
    const took = performance.now() - begin
    t.diagnostic(`${Math.round(took)} ms, ${lost} forms that were gone`)
    assert.match(message, /did not get into this state/)
    assert.ok(lost > 1 && took < 9_000, `${lost} forms, ${took} ms`)
    assert.deepEqual([acting.questions, acting.site.posts], [[], []])
  })
  await t.test('a moment later, when there is a new one', async (t) => {
    const asked = acting.questions.length
    await acting.openNext(leads(given(`<script>setInterval(() => { ${add}; setTimeout(() => form.remove(), 200) }, 50)</script>`), 1_000))
    const begin = performance.now()
    const { message } = await acting.fails(504, 'timeout', [GO, { type: 'wait', text: 'Never' }], { timeoutMs: 10_000 })
    const took = performance.now() - begin
    t.diagnostic(`${Math.round(took)} ms, ${acting.questions.length - asked} questions`)
    assert.match(message, /did not get into this state/)
    assert.ok(took < 9_000, `${took} ms`)
  })
})

test('pages that follow each other in a wait and each send a form are asked about without a pause', async (t) => {
  const acting = await start(t)
  const page = await acting.open(leads(SENDS, 1_000))
  await answersWith(page, [SENDING, SENDING, '<p id="arrived">Arrived</p>'])
  const evaluate = page.evaluate.bind(page) as Evaluate
  let looks = 0
  page.evaluate = ((work: unknown, argument?: unknown) => {
    if (String(work).includes('#arrived')) looks++
    return evaluate(work, argument)
  }) as Page['evaluate']
  const calling = acting.act([GO, { type: 'wait', selector: '#arrived' }], { timeoutMs: 20_000 })
  // Counted and not timed: the wait looks for its element once and then asks about the form of the page that came.
  // With half a second between two looks for a held form it would look for the element many times in between.
  const between: number[] = []
  for (let n = 0; n < 3; n++) {
    const question = await acting.question(n)
    const before = looks
    await acting.answer(question, true)
    if (n === 2) break
    await acting.question(n + 1)
    between.push(looks - before)
  }
  t.diagnostic(`${between.join(' and ')} looks for the element between the questions`)
  assert.ok(between.every((count) => count >= 1 && count <= 2), `${between.join(' and ')} looks`)
  assert.deepEqual((await calling).results.map(({ submitted }) => submitted), [undefined, true])
  assert.deepEqual([acting.questions.length, acting.site.posts.length], [3, 3])
})
