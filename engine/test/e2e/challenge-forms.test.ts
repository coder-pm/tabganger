import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Page } from 'patchright'
import type { Limits } from '../../src/limits.ts'
import type { Acting } from '../helpers/acting.ts'
import { startActing } from '../helpers/acting.ts'
import { waitFor } from '../helpers/wait.ts'
import { given } from '../site/server.ts'

const TIMES: Partial<Limits> = { submitMs: 500, challengeGraceMs: 400, challengeLookMs: 50, challengeMs: 20_000, challengeLateLookMs: 60_000 }
const SIGN = `document.title = 'Just a moment...'`
const UNSIGN = `document.title = 'Cleared'`
const GRID = `document.body.insertAdjacentHTML('beforeend', '<iframe id=grid src=/recaptcha/api2/bframe style=width:400px;height:580px></iframe>')`
const ORDER = '<form id="order" method="post" action="/posted"><input type="hidden" name="order" value="buy"></form>'
const GO = '<button id="go" type="button">Go</button>'
const SAVE = '<form id="form" method="post" action="/posted"><input name="a" value="v"><button id="save">Save</button></form>'
/** A challenge that sends its own form after 1.2 seconds. */
const CHALLENGE = '/challenge?sign=title&by=form&ms=1200'

/** A challenge that sends its own form after this time and gets this page for it. The sign can come later than the page. */
const sending = (next: string, ms: number, signMs = 0): string =>
  given(`<form id="pass" action="/given"><input type="hidden" name="body" value="${next}"></form><script>setTimeout(() => { ${SIGN}; setTimeout(() => document.getElementById('pass').requestSubmit(), ${ms}) }, ${signMs})</script>`)

const start = (t: TestContext, limits: Partial<Limits> = {}): Promise<Acting> => startActing(t, { ...TIMES, ...limits })
/**
 * Opens a page with the form of `SAVE` and puts the focus into its field. The page does not do that itself with
 * `autofocus`, because a browser can take a moment for it and a key that comes before goes nowhere.
 */
const openSave = async (acting: Acting): Promise<Page> => {
  const page = await acting.open(given(SAVE))
  await page.focus('[name="a"]')
  return page
}
const click = (selector: string): object => ({ type: 'click', selector })
const wait = (ms: number): object => ({ type: 'wait', ms })
const scripted = (html: string, script: string): string => given(`${html}<script>const by = (id) => document.getElementById(id); ${script}</script>`)
const onGo = (script: string): string => `by('go').onclick = () => { ${script} };`
const paths = ({ site }: Acting): string[] => site.posts.map(({ path }) => path)
/** Whether the user has got a page. */
const wasHanded = ({ engine }: Acting): boolean => engine.states.some(({ attention }) => attention.length > 0)
const mark = ({ engine }: Acting): Promise<true> => waitFor('an entry', () => engine.state.attention.length > 0 || null)

for (const [kind, sign] of [['takes the page', SIGN], ['lies over the page', GRID]] as const) {
  test(`a call ends in time when the page hangs after an answer about its form and a challenge ${kind}`, async (t) => {
    const acting = await start(t)
    const page = await acting.open(scripted(ORDER + GO, onGo(`${sign}; setTimeout(() => by('order').requestSubmit(), 300)`)))
    const failed = acting.fails(504, 'timeout', [click('#go'), wait(1)], { timeoutMs: 6_000, challengeTimeoutMs: 3_000 })
    const question = await acting.question()
    page.evaluate('setTimeout(() => { for (;;); }, 50)').catch(() => {})
    await sleep(500)
    await acting.answer(question, true)
    const answered = Date.now()
    await failed
    assert.ok(Date.now() - answered < 8_000, `${Date.now() - answered} ms`)
  })
}

for (const [what, waiting, script] of [
  ['a time', wait(4_000), ''],
  ['an element', { type: 'wait', selector: '#cleared' }, ''],
  ['a text', { type: 'wait', text: 'In' }, ''],
  // The page never finishes loading and becomes a challenge a little later.
  ['the load', { type: 'wait', for: 'load' }, '<img src="/silent">'],
] as const) {
  test(`nobody is asked about the form of a challenge that comes in a wait for ${what}`, async (t) => {
    const acting = await start(t, { challengeGraceMs: 8_000, arriveMs: 300 })
    const challenge = sending('<p id=cleared>In</p>', 1_200, script === '' ? 0 : 1_500) + encodeURIComponent(script)
    await acting.open(scripted(GO, onGo(`setTimeout(() => { location.href = ${JSON.stringify(challenge)} }, ${script === '' ? 800 : 0})`)))
    const { results } = await acting.act([click('#go'), waiting])
    assert.deepEqual([results.length, acting.questions], [2, []])
    assert.equal(await acting.page.textContent('#cleared'), 'In')
    // The form went out in the middle of the wait and not at its end.
    if (what === 'a time') assert.ok((await acting.page.evaluate<number>('performance.now()')) > 1_500)
  })
}

test('the time that the user takes is not a part of a wait', async (t) => {
  const acting = await start(t)
  await acting.open(scripted(GO, onGo(`setTimeout(() => { ${SIGN} }, 500); setTimeout(() => { ${UNSIGN}; document.body.dataset.solved = performance.now() }, 3000)`)))
  const { results } = await acting.act([click('#go'), wait(1_500)])
  assert.equal(results.length, 2)
  const solved = Number(await acting.page.getAttribute('body', 'data-solved'))
  assert.ok((await acting.page.evaluate<number>('performance.now()')) - solved > 500)
})

test('nobody is asked about the form of a challenge in a tab that the page has opened', async (t) => {
  const acting = await start(t)
  await acting.open(scripted(GO, onGo(`window.open(${JSON.stringify(CHALLENGE)})`)))
  await acting.act([click('#go'), wait(2_500)])
  assert.deepEqual([acting.questions, paths(acting), await acting.page.title()], [[], ['/challenge'], 'Cleared'])
})

test('a tab that the page has opened is handed to the user when its challenge stays', async (t) => {
  const acting = await start(t, { challengeMs: 500 })
  await acting.open(scripted(GO, onGo(`window.open(${JSON.stringify(sending(`<script>${SIGN}</script>`, 700))})`)))
  const { message, tabId } = await acting.fails(409, 'challenge_required', [click('#go'), wait(1_500)])
  assert.match(message, /tab that this page has opened/)
  assert.equal(tabId, acting.tabId)
  assert.equal(acting.engine.state.attention.length, 1)
  assert.notEqual(acting.engine.state.attention[0]?.tabId, tabId)
  assert.deepEqual(acting.questions, [])
})

test('the user is asked about a form of the page that got the click, also when it shows a challenge then', async (t) => {
  const acting = await start(t)
  await acting.open(scripted(ORDER + GO, onGo(`${SIGN}; setTimeout(() => by('order').requestSubmit(), 300)`)))
  const denied = acting.fails(403, 'approval_denied', [click('#go')])
  await acting.answer(await acting.question(), false)
  await denied
  assert.deepEqual(acting.site.posts, [])
})

test('a form that is held while a slow frame is asked is not dropped', async (t) => {
  const acting = await start(t)
  const slow = given(`<script>onmessage = () => { for (const end = Date.now() + 4000; Date.now() < end;); }</script>`)
  const page = await acting.open(
    scripted(
      ORDER + GO,
      `const frame = document.createElement('iframe'); frame.src = 'http://localhost:' + location.port + ${JSON.stringify(slow)}; document.body.append(frame);
      ${onGo(`${SIGN}; setTimeout(() => frame.contentWindow.postMessage('', '*'), 330); setTimeout(() => by('order').requestSubmit(), 1300)`)}`,
    ),
  )
  await waitFor('the frame', () => page.frames().length === 2)
  await sleep(500)
  const denied = acting.fails(403, 'approval_denied', [click('#go'), wait(1)], { challengeTimeoutMs: 6_000 })
  await acting.answer(await acting.question(), false)
  await denied
  assert.deepEqual(acting.site.posts, [])
})

for (const [what, action] of [['a click', click('#save')], ['a key', { type: 'press', key: 'Enter' }]] as const) {
  test(`after ${what} the call does not say that nothing was sent when the user had the page`, async (t) => {
    const acting = await start(t)
    const page = await openSave(acting)
    const failed = acting.fails(409, 'approval_stale', [action])
    const question = await acting.question()
    await page.evaluate(SIGN)
    await acting.answer(question, true)
    await mark(acting)
    await page.click('#save')
    const { message, submitted } = await failed
    assert.match(message, /was with the user.*does not know.*Read the content/)
    assert.doesNotMatch(message, /Nothing was sent|try again/)
    assert.deepEqual([submitted, acting.questions.length, paths(acting)], [undefined, 1, ['/posted']])
  })

  test(`${what} is not done when the page has sent the form before the user got it`, async (t) => {
    // The engine waits this long after the first click before it gives the page away.
    const acting = await start(t, { submitMs: 2_500 })
    const page = await acting.open(given(`<p id="text">Text</p>${SAVE.replace('action=', 'target="frame" action=')}<iframe name="frame"></iframe><script>document.getElementById('save').addEventListener('mousedown', () => { document.body.dataset.pressed = 1 })</script>`))
    const focus = { type: 'press', key: 'Shift+Tab' }
    const calling = acting.act(what === 'a key' ? [click('#text'), { type: 'press', key: 'Tab' }, action] : [click('#text'), focus, action])
    const question = await acting.question()
    await page.evaluate(SIGN)
    await acting.answer(question, true)
    await sleep(300)
    await page.evaluate(`document.getElementById('form').requestSubmit(document.getElementById('save'))`)
    await mark(acting)
    await page.evaluate(UNSIGN)
    assert.equal((await calling).results[2]?.submitted, true)
    assert.deepEqual([acting.questions.length, paths(acting), await page.getAttribute('body', 'data-pressed')], [1, ['/posted'], null])
  })
}

test('a form that a script sends is not let go when a challenge comes while the user is asked', async (t) => {
  const acting = await start(t)
  const page = await acting.open(scripted(ORDER + GO, onGo(`by('order').requestSubmit()`)))
  const failed = acting.fails(409, 'approval_stale', [click('#go')])
  const question = await acting.question()
  await page.evaluate(SIGN)
  await acting.answer(question, true)
  await mark(acting)
  await page.evaluate(UNSIGN)
  const { message, submitted } = await failed
  assert.match(message, /was with the user.*does not know.*Read the content/)
  assert.deepEqual([submitted, acting.questions.length, acting.site.posts], [undefined, 1, []])
})

for (const graceMs of [400, 3_000]) {
  test(`the user is asked again about a form that a script sent when a challenge passes by itself, with ${graceMs} ms for that`, async (t) => {
    const acting = await start(t, { challengeGraceMs: graceMs })
    const page = await acting.open(scripted(ORDER + GO, onGo(`by('order').requestSubmit()`)))
    const calling = acting.act([click('#go')])
    const question = await acting.question()
    await page.evaluate(SIGN)
    await acting.answer(question, true)
    await sleep(150)
    await page.evaluate(UNSIGN)
    const again = await acting.question(1)
    assert.deepEqual(acting.site.posts, [])
    await acting.answer(again, true)
    assert.equal((await calling).results[0]?.submitted, true)
    assert.deepEqual([acting.questions.length, paths(acting), wasHanded(acting)], [2, ['/posted'], false])
  })
}

const FRAMED_ORDER = ORDER.replace('action=', 'target="frame" action=') + '<iframe name="frame"></iframe>'
for (const [what, order, graceMs, isHanded] of [
  ['before a challenge has passed and stays', FRAMED_ORDER, 4_000, false],
  ['before a challenge has passed and leaves', ORDER, 4_000, false],
  ['before the user gets the page', FRAMED_ORDER, 2_000, true],
] as const) {
  test(`a held form counts as sent when the page sends it ${what}`, async (t) => {
    const acting = await start(t, { challengeGraceMs: graceMs })
    const page = await acting.open(scripted(order + GO, onGo(`by('order').requestSubmit()`)))
    const calling = acting.act([click('#go')])
    const question = await acting.question()
    await page.evaluate(SIGN)
    await acting.answer(question, true)
    await sleep(1_000)
    assert.deepEqual(acting.site.posts, [])
    await page.evaluate(`document.getElementById('order').requestSubmit()`)
    await waitFor('the post', () => acting.site.posts.length === 1)
    if (isHanded) await mark(acting)
    // The page that leaves with the form gets another one, which has no sign and may not be there yet.
    if (order === FRAMED_ORDER) await page.evaluate(UNSIGN)
    assert.equal((await calling).results[0]?.submitted, true)
    assert.deepEqual([acting.questions.length, paths(acting), wasHanded(acting)], [1, ['/posted'], isHanded])
  })
}

test('nobody is told that the user had the page when a challenge has passed by itself and the held form is gone', async (t) => {
  const acting = await start(t, { challengeGraceMs: 3_000 })
  const page = await acting.open(scripted(ORDER + GO, onGo(`by('order').requestSubmit()`)))
  const failed = acting.fails(409, 'approval_stale', [click('#go')])
  const question = await acting.question()
  await page.evaluate(SIGN)
  await acting.answer(question, true)
  await sleep(1_000)
  await page.evaluate(`document.getElementById('order').remove(); ${UNSIGN}`)
  const { message, submitted } = await failed
  assert.match(message, /does not know.*Read the content/)
  assert.doesNotMatch(message, /with the user|Nothing was sent/)
  assert.deepEqual([submitted, acting.questions.length, acting.site.posts, wasHanded(acting)], [undefined, 1, [], false])
})

for (const [what, onClick, second] of [
  ['with the first', `by('order').requestSubmit(); by('other').requestSubmit()`, null],
  ['before the user is needed', `by('order').requestSubmit()`, 'grace'],
  ['when the user is needed', `by('order').requestSubmit()`, 'attention'],
] as const) {
  test(`two forms go out one after the other when a picture task comes with the first and the second comes ${what}`, async (t) => {
    const acting = await start(t, { challengeGraceMs: 1_000 })
    const [one, two] = ['order', 'other'].map((id) => `<form id="${id}" method="post" action="/posted" target="${id}-frame"><input type="hidden" name="${id}" value="buy"></form><iframe name="${id}-frame"></iframe>`)
    const page = await acting.open(scripted(`${one}${two}${GO}`, onGo(onClick)))
    const calling = acting.act([click('#go')])
    const question = await acting.question()
    await page.evaluate(GRID)
    await acting.answer(question, true)
    const send = (): Promise<unknown> => page.evaluate(`document.getElementById('other').requestSubmit()`)
    if (second === 'grace') {
      await sleep(300)
      await send()
    }
    await mark(acting)
    if (second === 'attention') await send()
    await sleep(300)
    // The task is still there, so nobody is asked yet and nothing goes out.
    assert.deepEqual([acting.questions.length, acting.site.posts], [1, []])
    await page.evaluate(`document.getElementById('grid').remove()`)
    const next = await acting.question(1)
    await waitFor('the first form', () => acting.site.posts.length === 1)
    await acting.answer(next, true)
    assert.equal((await calling).results[0]?.submitted, true)
    assert.deepEqual([acting.questions.length, acting.site.posts.map(({ body }) => body)], [2, ['order=buy', 'other=buy']])
  })
}

test('a form that comes with a picture task goes out after the task', async (t) => {
  const acting = await start(t)
  const page = await acting.open(scripted(ORDER + GO, onGo(`by('order').requestSubmit()`)))
  const calling = acting.act([click('#go')])
  const question = await acting.question()
  await page.evaluate(GRID)
  await acting.answer(question, true)
  await mark(acting)
  assert.deepEqual(acting.site.posts, [])
  await page.evaluate(`document.getElementById('grid').remove()`)
  assert.equal((await calling).results[0]?.submitted, true)
  assert.deepEqual([acting.questions.length, paths(acting)], [1, ['/posted']])
})

test('a form is sent once when the answer to it is a challenge', async (t) => {
  const acting = await start(t)
  await acting.open(given(`<form action="/given"><input type="hidden" name="body" value="<script>${SIGN}</script>"><button id="save">Save</button></form>`))
  const asked = acting.site.asked.length
  const calling = acting.act([click('#save'), wait(100)])
  await acting.answer(await acting.question(), true)
  await mark(acting)
  await acting.page.evaluate(UNSIGN)
  assert.equal((await calling).results[0]?.submitted, true)
  assert.deepEqual([acting.questions.length, acting.site.asked.slice(asked).filter((path) => path === '/given')], [1, ['/given']])
})

test('a form call tells that its form went out after a challenge', async (t) => {
  const acting = await start(t)
  const page = await acting.open(given(SAVE))
  const calling = acting.form({ fields: [{ selector: '[name=a]', value: 'w' }], submit: true })
  const question = await acting.question()
  await page.evaluate(SIGN)
  await acting.answer(question, true)
  await mark(acting)
  await page.evaluate(UNSIGN)
  await acting.answer(await acting.question(1), true)
  assert.equal((await calling).submitted, true)
  assert.deepEqual(acting.site.posts.map(({ body }) => body), ['a=w'])
})
