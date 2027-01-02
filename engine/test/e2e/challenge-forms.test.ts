import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Frame, Page } from 'patchright'
import { replacedDocuments } from '../../src/browser/replaced-documents.ts'
import type { Limits } from '../../src/limits.ts'
import type { ApprovalRequest } from '../../src/protocol.ts'
import { lost } from '../../src/submits.ts'
import type { Acting } from '../helpers/acting.ts'
import { startActing } from '../helpers/acting.ts'
import { captureLog } from '../helpers/log.ts'
import { playServices, SERVICES } from '../helpers/services.ts'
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
/** Resolves when the engine has seen a challenge. */
const seen = ({ dataDir }: Acting): Promise<true> =>
  waitFor('a challenge', () => {
    const log = join(dataDir, 'activity.log')
    // The engine writes the log a moment after the event.
    return (existsSync(log) && readFileSync(log, 'utf8').includes('challenge.seen')) || null
  })
/** Resolves when the engine knows that the client of a call with actions has left. `log` is what it has logged. */
const left = (log: () => string): Promise<boolean> =>
  waitFor('the engine to hear that the client has left', () => / route=\/v1\/tabs\/:id\/actions status=499 /.test(log()))
/** Puts a picture task over the page. The engine knows its frame by the address, which the frame has a moment later. */
async function showTask(page: Page): Promise<void> {
  await page.evaluate(GRID)
  await waitFor('the frame of the picture task', () => page.frames().some((frame) => frame.url().endsWith('/recaptcha/api2/bframe')))
}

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

test('a call fails when a frame says too late that it held a form', async (t) => {
  // A question about the form would wait for an answer that never comes.
  const acting = await start(t, { approvalMs: 5_000 })
  const page = await acting.open(scripted(`<iframe id="i" srcdoc="${SAVE.replaceAll('"', '&quot;')}"></iframe>${GO}`, onGo(SIGN)))
  const frame = await waitFor('the frame', () => page.frames()[1])
  await frame.waitForSelector('#save')
  const evaluate = frame.evaluate.bind(frame) as (work: unknown, argument?: unknown) => Promise<unknown>
  const { promise: held, resolve: letGo } = Promise.withResolvers<void>()
  let isHeld = false
  let isAnswered = false
  frame.evaluate = (async (work: unknown, argument?: unknown) => {
    if (isHeld || !Array.isArray(argument) || argument[1] !== 'disarm') return evaluate(work, argument)
    isHeld = true
    // The frame holds a form in the moment in which the guard is about to go.
    await evaluate(`document.getElementById('form').requestSubmit()`)
    const answer = await evaluate(work, argument)
    await held
    setTimeout(() => {
      isAnswered = true
    }, 500)
    return answer
  }) as Frame['evaluate']
  const failed = acting.fails(409, 'approval_stale', [click('#go'), wait(1)])
  // The user gets the page only when the engine has given up on the answer of the frame.
  await mark(acting)
  assert.equal(isHeld, true)
  letGo()
  await waitFor('the end of the answer', () => isAnswered)
  await page.evaluate(UNSIGN)
  await failed
  assert.deepEqual([acting.questions, acting.site.posts], [[], []])
  await frame.click('#save')
  await waitFor('the post of the user', () => acting.site.posts.length === 1, 2_000)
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
    assert.doesNotMatch(message, /Nothing was sent|sent nothing after that|did not let that form go|try again/)
    assert.deepEqual([submitted, acting.questions.length, paths(acting)], [undefined, 1, ['/posted']])
  })

  test(`${what} is not done when the page has sent the form before the user got it`, async (t) => {
    // The engine waits this long after the first click before it gives the page away.
    const acting = await start(t, { submitMs: 5_000 })
    const page = await acting.open(given(`<p id="text">Text</p>${SAVE.replace('action=', 'target="frame" action=')}<iframe name="frame"></iframe><script>document.getElementById('save').addEventListener('mousedown', () => { document.body.dataset.pressed = 1 })</script>`))
    const focus = { type: 'press', key: 'Shift+Tab' }
    const calling = acting.act(what === 'a key' ? [click('#text'), { type: 'press', key: 'Tab' }, action] : [click('#text'), focus, action])
    const question = await acting.question()
    await page.evaluate(SIGN)
    await acting.answer(question, true)
    await seen(acting)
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

for (const [graceMs, submitMs] of [[1_500, 2_000], [3_000, 500]] as const) {
  test(`the user is asked again about a form that a script sent when a challenge passes by itself, with ${graceMs} ms for that`, async (t) => {
    const acting = await start(t, { challengeGraceMs: graceMs, submitMs })
    const page = await acting.open(scripted(ORDER + GO, onGo(`by('order').requestSubmit()`)))
    const calling = acting.act([click('#go')])
    const question = await acting.question()
    await page.evaluate(SIGN)
    await acting.answer(question, true)
    await seen(acting)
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

for (const [what, target] of [['stays', 'target="frame"'], ['leaves', '']] as const) {
  test(`a form call counts a held form as sent when the page sends it before a challenge has passed and ${what}`, async (t) => {
    const acting = await start(t, { challengeGraceMs: 4_000 })
    const page = await acting.open(
      scripted(
        `<form id="order" method="post" action="/posted" ${target}><input name="a"><button id="save">Save</button></form><iframe name="frame"></iframe>`,
        `by('save').onclick = (event) => { event.preventDefault(); setTimeout(() => by('order').requestSubmit(), 50) }`,
      ),
    )
    const calling = acting.form({ fields: [{ selector: '[name=a]', value: 'w' }], submit: true })
    await acting.answer(await acting.question(), true)
    const question = await acting.question(1)
    await page.evaluate(SIGN)
    await acting.answer(question, true)
    await sleep(1_000)
    assert.deepEqual(acting.site.posts, [])
    await page.evaluate(`document.getElementById('order').requestSubmit()`)
    await waitFor('the post', () => acting.site.posts.length === 1)
    if (what === 'stays') await page.evaluate(UNSIGN)
    assert.equal((await calling).submitted, true)
    assert.deepEqual([acting.questions.length, acting.site.posts.map(({ body }) => body)], [2, ['a=w']])
  })
}

const FRAMED_SAVE = SAVE.replace('action=', 'target="frame" action=') + '<iframe name="frame"></iframe>'
/** Sends the form of `SAVE` as its button does. */
const SEND_SAVE = `document.getElementById('form').requestSubmit(document.getElementById('save'))`
for (const [what, html, call] of [
  ['a click', FRAMED_SAVE, async (acting: Acting) => (await acting.act([click('#save')])).results[0]?.submitted],
  ['a click and leaves', SAVE, async (acting: Acting) => (await acting.act([click('#save')])).results[0]?.submitted],
  ['a key', FRAMED_SAVE, async (acting: Acting) => (await acting.act([{ type: 'press', key: 'Enter' }])).results[0]?.submitted],
  ['the button of a form call', FRAMED_SAVE, async (acting: Acting) => (await acting.form({ fields: [{ selector: '[name=a]', value: 'v' }], submit: true })).submitted],
] as const) {
  test(`nobody is asked again when the page sends the form of ${what} before a challenge has passed`, async (t) => {
    const acting = await start(t, { challengeGraceMs: 4_000 })
    const page = await acting.open(given(html))
    await page.focus('[name="a"]')
    const calling = call(acting)
    const question = await acting.question()
    await page.evaluate(SIGN)
    await acting.answer(question, true)
    // By then the guard is out.
    await sleep(1_500)
    await page.evaluate(SEND_SAVE)
    await waitFor('the post', () => acting.site.posts.length === 1)
    if (html === FRAMED_SAVE) await page.evaluate(UNSIGN)
    // The call would wait for the answer to a second question.
    const submitted = await Promise.race([calling, waitFor('a second question', () => acting.questions[1]).then(() => 'asked again', () => 'no question')])
    assert.equal(submitted, true)
    assert.deepEqual([acting.questions.length, paths(acting), wasHanded(acting)], [1, ['/posted'], false])
  })
}

test('the form of a click is watched again after the user has had the page once', async (t) => {
  const acting = await start(t, { challengeGraceMs: 1_500 })
  const page = await acting.open(given(FRAMED_SAVE))
  const calling = acting.act([click('#save')])
  const question = await acting.question()
  await page.evaluate(SIGN)
  await acting.answer(question, true)
  await mark(acting)
  await page.evaluate(UNSIGN)
  const again = await acting.question(1)
  await page.evaluate(SIGN)
  await acting.answer(again, true)
  await sleep(1_000)
  await page.evaluate(`${SEND_SAVE}; ${UNSIGN}`)
  const submitted = await Promise.race([calling.then(({ results }) => results[0]?.submitted), waitFor('a third question', () => acting.questions[2]).then(() => 'asked again', () => 'no question')])
  assert.equal(submitted, true)
  assert.deepEqual([acting.questions.length, paths(acting)], [2, ['/posted']])
})

test('a click fails as one that nobody knows the end of when the user sends its form and the page removes it', async (t) => {
  const acting = await start(t)
  const page = await acting.open(scripted(FRAMED_SAVE, `by('form').onsubmit = () => setTimeout(() => by('form').remove(), 50)`))
  const failed = acting.fails(409, 'approval_stale', [click('#save')])
  const question = await acting.question()
  await page.evaluate(SIGN)
  await acting.answer(question, true)
  await mark(acting)
  await page.click('#save')
  await waitFor('the end of the form', () => page.evaluate(`!document.getElementById('form')`))
  await page.evaluate(UNSIGN)
  assert.match((await failed).message, /was with the user.*does not know.*Read the content/)
  assert.deepEqual([acting.questions.length, paths(acting)], [1, ['/posted']])
})

test('a form call fails as one that nobody knows the end of when the page leaves while the user has it', async (t) => {
  const acting = await start(t)
  const page = await acting.open(given('<form id="order" method="post" action="/posted"><input name="a"><button type="button" id="send">Send</button></form>'))
  const failed = acting.formFails(409, 'approval_stale', { fields: [{ selector: '[name=a]', value: 'w' }], submit: { selector: '#send' } })
  const question = await acting.question()
  await page.evaluate(SIGN)
  await acting.answer(question, true)
  await mark(acting)
  await page.evaluate(`document.getElementById('order').requestSubmit()`)
  assert.match((await failed).message, /was with the user.*does not know.*Read the content/)
  assert.deepEqual([acting.questions.length, acting.site.posts.map(({ body }) => body)], [1, ['a=w']])
})

test('a click fails with approval_stale when its button goes away while a challenge passes by itself', async (t) => {
  const acting = await start(t, { challengeGraceMs: 4_000 })
  const page = await acting.open(given(SAVE))
  const failed = acting.fails(409, 'approval_stale', [click('#save')])
  const question = await acting.question()
  await page.evaluate(SIGN)
  await acting.answer(question, true)
  await sleep(1_000)
  await page.evaluate(`document.getElementById('save').remove(); ${UNSIGN}`)
  const { message } = await failed
  assert.match(message, /does not know.*Read the content/)
  assert.doesNotMatch(message, /with the user/)
  assert.deepEqual([acting.questions.length, acting.site.posts], [1, []])
})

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
  assert.doesNotMatch(message, /with the user|Nothing was sent|sent nothing after that|did not let that form go/)
  assert.deepEqual([submitted, acting.questions.length, acting.site.posts, wasHanded(acting)], [undefined, 1, [], false])
})

test('an allowed form that is held again after a challenge and then goes away is an error', async (t) => {
  const acting = await start(t, { challengeGraceMs: 3_000 })
  const page = await acting.open(scripted(ORDER + GO, onGo(`by('order').requestSubmit()`)))
  const failed = acting.fails(409, 'approval_stale', [click('#go')])
  const question = await acting.question()
  await page.evaluate(SIGN)
  await acting.answer(question, true)
  await seen(acting)
  const frame = page.mainFrame()
  const evaluate = frame.evaluate.bind(frame) as (...args: unknown[]) => Promise<unknown>
  let isGone = false
  frame.evaluate = (async (work: unknown, argument?: unknown) => {
    const answer = await evaluate(work, argument)
    // The engine holds the form again and has not asked about it yet.
    if (!isGone && (argument as unknown[] | undefined)?.[1] === 'unpark') {
      isGone = true
      await evaluate(`document.getElementById('order').remove()`)
    }
    return answer
  }) as Frame['evaluate']
  await page.evaluate(UNSIGN)
  const { message, submitted } = await failed
  assert.equal(message, lost().message)
  await sleep(300)
  assert.deepEqual([isGone, submitted, acting.questions.length, acting.site.posts, wasHanded(acting)], [true, undefined, 1, [], false])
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
    await showTask(page)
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
  await showTask(page)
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

const hidden = (id: string): string => `<form id="${id}" method="post" action="/posted" target="${id}-frame"><input type="hidden" name="${id}" value="buy"></form><iframe name="${id}-frame"></iframe>`

test('the user is asked about a second held form of a new page also when a challenge comes with the first question', async (t) => {
  const acting = await start(t, { challengeGraceMs: 8_000 })
  const next = scripted(hidden('order') + hidden('other'), `setTimeout(() => { by('order').requestSubmit(); by('other').requestSubmit() }, 700)`)
  await acting.open(given(`<a id="go" href="${next.replaceAll('"', '&quot;')}">Go</a>`))
  const calling = acting.act([click('#go'), wait(1_500)])
  const first = await acting.question()
  await acting.page.evaluate(SIGN)
  await acting.answer(first, true)
  const second = await acting.question(1)
  const targets = [first, second].map(({ summary }) => (summary as { fields: Array<{ name: string }> }).fields.map(({ name }) => name))
  assert.deepEqual([targets, acting.site.posts], [[['order'], ['other']], []])
  await acting.answer(second, true)
  await waitFor('the second form', () => acting.site.posts.length === 1)
  await acting.page.evaluate(UNSIGN)
  // The first one has not gone out, so its answer is over with the challenge as always.
  await acting.answer(await acting.question(2), true)
  await calling
  assert.deepEqual([acting.questions.length, acting.site.posts.map(({ body }) => body)], [3, ['other=buy', 'order=buy']])
})

test('a form that a script sends later in the call is held when a challenge has passed right after a question about another form', async (t) => {
  // The engine waits this long after the click before it asks about what is held and gives the page away.
  const acting = await start(t, { submitMs: 4_000, challengeLookMs: 300 })
  const page = await acting.open(scripted(`${hidden('order')}${hidden('other')}${GO}`, onGo(GRID)))
  const calling = acting.act([click('#go'), wait(5_000)])
  await mark(acting)
  await page.evaluate(SIGN)
  await waitFor('the challenge that takes the page', () => acting.engine.state.attention[0]?.challenge === 'cloudflare')
  await page.evaluate(`document.getElementById('order').requestSubmit()`)
  const first = await acting.question()
  // Only the form that the engine lets go runs this. The page is clear at the next look.
  await page.evaluate(`document.getElementById('order').addEventListener('submit', () => {
    ${UNSIGN}
    document.getElementById('grid').remove()
    setTimeout(() => document.getElementById('other').requestSubmit(), 1500)
  })`)
  await acting.answer(first, true)
  const next = await waitFor('a second question or a second post', () => acting.questions[1] ?? (acting.site.posts.length > 1 ? 'sent' : null))
  assert.ok(next !== 'sent', 'the second form went out and nobody was asked')
  assert.deepEqual(acting.site.posts.map(({ body }) => body), ['order=buy'])
  await acting.answer(next, true)
  await calling
  assert.deepEqual([acting.questions.length, acting.site.posts.map(({ body }) => body)], [2, ['order=buy', 'other=buy']])
})

test('the user is asked once about a held form and then has the page when the challenge stays', async (t) => {
  const acting = await start(t)
  const page = await acting.open(scripted(`${hidden('order')}${FRAMED_SAVE}${GO}`, onGo(`${SIGN}; setTimeout(() => by('order').requestSubmit(), 300)`)))
  const calling = acting.act([click('#go'), wait(1)])
  await acting.answer(await acting.question(), true)
  await mark(acting)
  await page.click('#save')
  await waitFor('the form of the user', () => acting.site.posts.length === 2)
  await page.evaluate(UNSIGN)
  assert.equal((await calling).results.length, 2)
  assert.deepEqual([acting.questions.length, acting.site.posts.map(({ body }) => body)], [1, ['order=buy', 'a=v']])
})

for (const [what, order] of [['stays', FRAMED_ORDER], ['leaves', ORDER]] as const) {
  test(`a held form counts as sent when the page sends it during a picture task and ${what}`, async (t) => {
    const acting = await start(t)
    const page = await acting.open(scripted(order + GO, onGo(`by('order').requestSubmit()`)))
    const calling = acting.act([click('#go'), wait(1)])
    const question = await acting.question()
    await showTask(page)
    await acting.answer(question, true)
    await mark(acting)
    await page.evaluate(`document.getElementById('order').requestSubmit()`)
    await waitFor('the post', () => acting.site.posts.length === 1)
    if (what === 'stays') await page.evaluate(`document.getElementById('grid').remove()`)
    const { results } = await calling
    assert.deepEqual([results.length, results[0]?.submitted], [2, true])
    assert.deepEqual([acting.questions.length, paths(acting)], [1, ['/posted']])
  })
}

test('the user is asked about a form of the page in a frame that it has sent into the frame of a service', async (t) => {
  const acting = await start(t)
  await playServices(acting, '<iframe src="about:blank"></iframe>')
  const inner = scripted(ORDER, `onmessage = () => by('order').requestSubmit()`)
  const page = await acting.open(scripted(`<iframe src="${SERVICES.reCAPTCHA}" width="90" height="60"></iframe>${GO}`, onGo(`frames[0][0].postMessage('', '*')`)))
  await waitFor('the inner frame', () => page.frames().length === 3)
  const address = acting.site.url.replace('127.0.0.1', 'localhost') + inner
  await page.evaluate(`void (frames[0][0].location = ${JSON.stringify(address)})`)
  const frame = await waitFor('the page in it', () => page.frames().find((one) => one.url().startsWith('http://localhost')))
  await frame.waitForLoadState()
  const calling = acting.act([click('#go')])
  const question = await acting.question()
  assert.deepEqual(acting.site.posts, [])
  await acting.answer(question, true)
  assert.equal((await calling).results[0]?.submitted, true)
  assert.deepEqual([acting.questions.length, paths(acting)], [1, ['/posted']])
})

/** Waits for the question that comes after this many others. Only this many forms have gone out by then. */
async function askedFirst(acting: Acting, before = 0, posts = 0): Promise<ApprovalRequest> {
  const next = await waitFor('a question or a post', () => acting.questions[before] ?? (acting.site.posts.length > posts ? 'sent' : null))
  assert.ok(next !== 'sent', 'a form went out and nobody was asked')
  assert.equal(acting.site.posts.length, posts)
  return next
}
const send = (id: string): string => `document.getElementById('${id}').requestSubmit()`
/** A page that sends its form after this time or, without one, right behind the form. Has no double quotes, so that it fits into an attribute. */
const sender = (ms?: number): string => {
  const work = 'document.forms[0].requestSubmit()'
  return `<form method=post action=/posted><input type=hidden name=order value=buy></form><script>${ms === undefined ? work : `setTimeout(() => ${work}, ${ms})`}</script>`
}
const leadsTo = (path: string): string => scripted(GO, onGo(`location.href = ${JSON.stringify(path)}`))
/** With few looks, so that much can happen between two of them. */
const RARE: Partial<Limits> = { submitMs: 500, challengeLookMs: 3_000, challengeGraceMs: 8_000 }

test('a form that a script sends is held when a challenge has passed before the guard left', async (t) => {
  const acting = await start(t, { submitMs: 2_000, challengeLookMs: 5_000, challengeGraceMs: 12_000 })
  const page = await acting.open(scripted(hidden('order') + GO, onGo(SIGN)))
  const calling = acting.act([click('#go'), wait(12_000)])
  await seen(acting)
  await page.evaluate(`${UNSIGN}; setTimeout(() => ${send('order')}, 2500)`)
  await acting.answer(await askedFirst(acting), true)
  await calling
  assert.deepEqual([acting.questions.length, acting.site.posts.map(({ body }) => body)], [1, ['order=buy']])
})

test('the user has the page after the answer when the challenge stays', async (t) => {
  const acting = await start(t, { submitMs: 2_000, challengeLookMs: 8_000, challengeGraceMs: 16_000 })
  const page = await acting.open(
    scripted(
      hidden('order') + hidden('other') + GO,
      // Only the form that the engine lets go runs the listener.
      `by('order').addEventListener('submit', () => setTimeout(() => ${send('other')}, 3500)); ${onGo(`${SIGN}; setTimeout(() => ${send('order')}, 1000)`)}`,
    ),
  )
  const calling = acting.act([click('#go'), wait(1)])
  await acting.answer(await askedFirst(acting), true)
  await waitFor('the second form or a question about it', () => acting.site.posts.length === 2 || acting.questions.length === 2)
  assert.deepEqual([acting.questions.length, acting.site.posts.map(({ body }) => body)], [1, ['order=buy', 'other=buy']])
  await page.evaluate(UNSIGN)
  await calling
  assert.equal(acting.questions.length, 1)
})

test('a form that follows an allowed one at once is asked about during a challenge', async (t) => {
  const acting = await start(t, { submitMs: 2_000, challengeLookMs: 8_000, challengeGraceMs: 16_000 })
  const page = await acting.open(
    scripted(
      hidden('order') + hidden('other') + GO,
      // Only the form that the engine lets go runs the listener. The other form comes within `submitMs` of it.
      `by('order').addEventListener('submit', () => setTimeout(() => ${send('other')}, 1000)); ${onGo(`${SIGN}; setTimeout(() => ${send('order')}, 1000)`)}`,
    ),
  )
  const calling = acting.act([click('#go'), wait(1)])
  await acting.answer(await askedFirst(acting), true)
  await acting.answer(await askedFirst(acting, 1, 1), true)
  await waitFor('the second form', () => acting.site.posts.length === 2)
  await page.evaluate(UNSIGN)
  await calling
  assert.deepEqual([acting.questions.length, acting.site.posts.map(({ body }) => body)], [2, ['order=buy', 'other=buy']])
})

test('the guard is back after a challenge that passed as the guard left', async (t) => {
  const acting = await start(t, { submitMs: 4_000, challengeLookMs: 300 })
  const page = await acting.open(scripted(`${hidden('order')}${hidden('other')}${GO}`, onGo(GRID)))
  const calling = acting.act([click('#go'), wait(5_000)])
  await mark(acting)
  await page.evaluate(SIGN)
  await waitFor('the challenge that takes the page', () => acting.engine.state.attention[0]?.challenge === 'cloudflare')
  await page.evaluate(send('order'))
  const first = await acting.question()
  const main = page.mainFrame()
  const evaluate = main.evaluate.bind(main) as (work: unknown, argument?: unknown) => Promise<unknown>
  let isFirst = true
  main.evaluate = (async (work: unknown, argument?: unknown) => {
    const answer = await evaluate(work, argument)
    if (isFirst && Array.isArray(argument) && argument[1] === 'disarm') {
      isFirst = false
      await evaluate(`${UNSIGN}; document.getElementById('grid').remove()`)
    }
    return answer
  }) as Frame['evaluate']
  await acting.answer(first, true)
  await waitFor('the end of the wait', () => acting.engine.state.attention.length === 0)
  assert.equal(isFirst, false)
  await page.evaluate(send('other'))
  await acting.answer(await askedFirst(acting, 1, 1), true)
  await calling
  assert.deepEqual([acting.questions.length, acting.site.posts.map(({ body }) => body)], [2, ['order=buy', 'other=buy']])
})

test('typing that waited for a challenge goes on when the guard is back in the page', async (t) => {
  const acting = await start(t, { challengeLookMs: 300 })
  // The first character shows the challenge. The first one after the challenge sends the form.
  const page = await acting.open(
    scripted(
      `${hidden('order')}<input id="text">`,
      `let [isShown, isSent] = [false, false]; by('text').oninput = () => {
        if (!isShown) { isShown = true; ${SIGN} }
        else if (!isSent && document.title === 'Cleared') { isSent = true; by('order').requestSubmit() }
      }`,
    ),
  )
  const calling = acting.act([{ type: 'type', selector: '#text', text: 'a'.repeat(300) }])
  // The guard is out when the user has the page.
  await mark(acting)
  const main = page.mainFrame()
  const evaluate = main.evaluate.bind(main) as (work: unknown, argument?: unknown) => Promise<unknown>
  const evaluateAll = main.$$eval.bind(main) as (selector: string, work: unknown, argument?: unknown) => Promise<unknown>
  let held = 0
  const hold = async (): Promise<void> => {
    held++
    await sleep(3_000)
  }
  main.evaluate = (async (work: unknown, argument?: unknown) => {
    if (Array.isArray(argument) && argument[1] === 'arm') await hold()
    return evaluate(work, argument)
  }) as Frame['evaluate']
  // The search for forms in closed shadow roots puts the guard in as well.
  main.$$eval = (async (selector: string, work: unknown, argument?: unknown) => {
    await hold()
    return evaluateAll(selector, work, argument)
  }) as Frame['$$eval']
  await page.evaluate(UNSIGN)
  await acting.answer(await askedFirst(acting), true)
  await calling
  assert.ok(held > 0)
  assert.deepEqual([acting.questions.length, acting.site.posts.map(({ body }) => body)], [1, ['order=buy']])
})

for (const [ms, laterMs] of [[1_500, undefined], [1_500, 1_000], [250, 1_000]] as const) {
  test(`a form of the page that follows a challenge is held (${ms} ms, then ${laterMs ?? 0} ms)`, async (t) => {
    const acting = await start(t, RARE)
    await acting.open(leadsTo(sending(sender(laterMs), ms)))
    const calling = acting.act([click('#go'), wait(6_000)])
    const question = await askedFirst(acting)
    assert.equal(question.summary.target, `${acting.site.url}/posted`)
    await acting.answer(question, true)
    await calling
    assert.deepEqual([acting.questions.length, acting.site.posts.map(({ body }) => body)], [1, ['order=buy']])
  })
}

test('a second challenge page sends its form without a question', async (t) => {
  const acting = await start(t, RARE)
  await acting.open(leadsTo(sending(`<script>${SIGN}</script>${sender()}`, 1_500)))
  const calling = acting.act([click('#go'), wait(1)])
  await waitFor('the forms of both challenges', () => acting.site.posts.length === 1, 8_000)
  assert.equal((await calling).title, 'Posted')
  // The page with the button and both challenges, of which the first got the second for its form.
  assert.deepEqual([acting.questions, acting.site.asked.filter((path) => path === '/given').length], [[], 3])
})

test('a form in a frame of the page that follows a challenge is held', async (t) => {
  const acting = await start(t, RARE)
  await acting.open(leadsTo(sending(`<iframe src=${given(sender(1_000))}></iframe>`, 1_500)))
  const calling = acting.act([click('#go'), wait(6_000)])
  await acting.answer(await askedFirst(acting), true)
  await calling
  assert.deepEqual([acting.questions.length, paths(acting)], [1, ['/posted']])
})

test('a challenge page that changes its address keeps its forms free', async (t) => {
  const acting = await start(t, { challengeLookMs: 5_000, challengeGraceMs: 12_000 })
  await acting.open(
    leadsTo(
      given(`<form method="post" action="/posted"><input type="hidden" name="at"></form><script>${SIGN}; const [form] = document.forms
        setTimeout(() => { history.replaceState(null, '', '#a'); setTimeout(() => { form.elements.at.value = Date.now(); form.requestSubmit() }, 100) }, 1500)</script>`),
    ),
  )
  const calling = acting.act([click('#go'), wait(1)])
  const post = await waitFor('the post', () => acting.site.posts[0])
  const tookMs = Date.now() - Number(post.body.replace('at=', ''))
  assert.ok(tookMs < 1_500, `${tookMs} ms`)
  await calling
  assert.deepEqual(acting.questions, [])
})

/** A page whose button shows a challenge. A call has given up on it. */
async function givenUp(acting: Acting, html = ''): Promise<Page> {
  const page = await acting.open(scripted(html + GO, onGo(SIGN)))
  await acting.fails(409, 'challenge_required', [click('#go'), wait(1)], { challengeTimeoutMs: 500 })
  return page
}

test('a form is held in a tab that was with the user and does not answer', async (t) => {
  const acting = await start(t, { submitMs: 500, challengeLookMs: 1_000, challengeGraceMs: 400 })
  const page = await givenUp(acting, hidden('order'))
  // The page waits for the answer to its request and does nothing else from then on.
  const hang = `const request = new XMLHttpRequest(); request.open('GET', '/slow?ms=0', false); request.send(); for (const end = Date.now() + 2300; Date.now() < end;);`
  await page.evaluate(`${UNSIGN}; setTimeout(() => { ${hang} setTimeout(() => ${send('order')}, 200) })`)
  await waitFor('the page to hang', () => acting.site.asked.includes('/slow'))
  const calling = acting.act([wait(4_000)])
  await acting.answer(await askedFirst(acting), true)
  await calling
  assert.deepEqual([acting.questions.length, paths(acting)], [1, ['/posted']])
})

test('a call on a tab that was with the user and does not answer ends with challenge_required', async (t) => {
  const acting = await start(t)
  const page = await givenUp(acting)
  page.evaluate('setTimeout(() => { for (;;); }, 50)').catch(() => {})
  await sleep(500)
  await acting.fails(409, 'challenge_required', [wait(1_000)], { timeoutMs: 10_000, challengeTimeoutMs: 1_000 })
  assert.ok((await acting.agent.tabs(acting.profileId)).some(({ id }) => id === acting.tabId))
})

/** A challenge that stays. The end of its address tells it from the page that leads to it. */
const STAYS = `${given(`<script>${SIGN}</script>`)}&challenge`
const isAtChallenge = (page: Page): boolean => page.url().endsWith('&challenge')

test('a page that comes while the engine looks at a challenge keeps the guard', async (t) => {
  const acting = await start(t, RARE)
  const page = await acting.open(leadsTo(STAYS))
  const evaluate = page.evaluate.bind(page) as (work: unknown, argument?: unknown) => Promise<unknown>
  // The engine hears of a new page by the same event.
  let pages = 0
  const context = page.context()
  const open = context.newCDPSession.bind(context)
  context.newCDPSession = async (target) => {
    const session = await open(target)
    if (target === page) session.on('Page.frameNavigated', ({ frame: { parentId } }) => void (parentId === undefined && pages++))
    return session
  }
  let looks = 0
  // The first look is the one that finds the challenge. The second one is right before the guard leaves.
  page.evaluate = (async (work: unknown, argument?: unknown) => {
    const isLook = typeof work === 'string' && work.includes('textLength') && isAtChallenge(page)
    const answer = await evaluate(work, argument)
    if (isLook && ++looks === 2) {
      const [began, before] = [performance.now(), pages]
      await page.goto(acting.site.url + given(sender(1_000)), { waitUntil: 'commit' })
      t.diagnostic(`the page came in ${Math.round(performance.now() - began)} ms`)
      await waitFor('the engine to hear of the page', () => pages > before, 5_000)
    }
    return answer
  }) as Page['evaluate']
  const calling = acting.act([click('#go'), wait(6_000)])
  await acting.answer(await askedFirst(acting), true)
  await calling
  assert.deepEqual([looks, acting.questions.length, paths(acting)], [2, 1, ['/posted']])
})

test('a document that replaces a challenge without a navigation while the engine looks at it keeps the guard', async (t) => {
  const acting = await start(t, RARE)
  const page = await acting.open(leadsTo(STAYS))
  const evaluate = page.evaluate.bind(page) as (work: unknown, argument?: unknown) => Promise<unknown>
  const next = JSON.stringify(JSON.stringify(sender(1_000)))
  let looks = 0
  // The first look is the one that finds the challenge. The second one is right before the guard leaves.
  page.evaluate = (async (work: unknown, argument?: unknown) => {
    const isLook = typeof work === 'string' && work.includes('textLength') && isAtChallenge(page)
    const answer = await evaluate(work, argument)
    if (isLook && ++looks === 2) {
      const { told } = replacedDocuments()
      await evaluate(`void setTimeout(() => { location.href = 'javascript:' + encodeURIComponent(${next}) })`)
      await waitFor('the new document', () => replacedDocuments().told > told, 5_000)
      // The engine hears of it one turn later.
      await sleep(20)
    }
    return answer
  }) as Page['evaluate']
  const calling = acting.act([click('#go'), wait(6_000)])
  await acting.answer(await askedFirst(acting), true)
  await calling
  // The address stays the same, so later looks count too.
  assert.ok(looks >= 2, `${looks}`)
  assert.deepEqual([acting.questions.length, paths(acting)], [1, ['/posted']])
})

test('a new page sends its form when the client has left during a challenge', async (t) => {
  const acting = await start(t, { challengeLookMs: 3_000, challengeGraceMs: 8_000 })
  const page = await acting.open(leadsTo(STAYS))
  const main = page.mainFrame()
  const evaluate = main.evaluate.bind(main) as (work: unknown, argument?: unknown) => Promise<unknown>
  let isOut = false
  main.evaluate = (async (work: unknown, argument?: unknown) => {
    const answer = await evaluate(work, argument)
    if (Array.isArray(argument) && argument[1] === 'disarm' && isAtChallenge(page)) isOut = true
    return answer
  }) as Frame['evaluate']
  const client = new AbortController()
  const log = captureLog(t)
  const body = { actions: [click('#go'), wait(12_000)] }
  const calling = assert.rejects(acting.agent.call('POST', `/tabs/${acting.tabId}/actions`, { body, signal: client.signal }), { name: 'AbortError' })
  await waitFor('the guard to leave', () => isOut)
  // Right after a look, so that the call still waits for the next one when the page comes.
  await sleep(100)
  client.abort()
  await calling
  await left(log)
  await page.goto(acting.site.url + given(`${FRAMED_ORDER}<script>setTimeout(() => ${send('order')}, 200)</script>`))
  await waitFor('the post', () => acting.site.posts.length > 0)
  assert.deepEqual([acting.questions, paths(acting)], [[], ['/posted']])
})

test('a page sends its form again after a call whose client left as the guard was leaving', async (t) => {
  const acting = await start(t, { challengeLookMs: 1_000, challengeGraceMs: 8_000 })
  const page = await acting.open(leadsTo(`${given(`${FRAMED_ORDER}<script>${SIGN}</script>`)}&challenge`))
  const main = page.mainFrame()
  const evaluate = main.evaluate.bind(main) as (work: unknown, argument?: unknown) => Promise<unknown>
  const client = new AbortController()
  const log = captureLog(t)
  let isLeaving = false
  main.evaluate = (async (work: unknown, argument?: unknown) => {
    if (!isLeaving && Array.isArray(argument) && argument[1] === 'disarm' && isAtChallenge(page)) {
      isLeaving = true
      // The guard stays where a form is held in this moment.
      await evaluate(send('order'))
      client.abort()
      await left(log)
    }
    return evaluate(work, argument)
  }) as Frame['evaluate']
  const body = { actions: [click('#go'), wait(12_000)] }
  await assert.rejects(acting.agent.call('POST', `/tabs/${acting.tabId}/actions`, { body, signal: client.signal }), { name: 'AbortError' })
  assert.ok(isLeaving)
  // The call ends with its next look at the latest.
  await sleep(1_500)
  // The form that was held then is gone with the call.
  assert.deepEqual([acting.questions, paths(acting)], [[], []])
  await evaluate(send('order'))
  await waitFor('the post', () => acting.site.posts.length > 0, 5_000)
  assert.deepEqual([acting.questions, paths(acting)], [[], ['/posted']])
})

test('a page that comes while the guard leaves has it in its frames too', async (t) => {
  const acting = await start(t, RARE)
  const page = await acting.open(leadsTo(STAYS))
  const main = page.mainFrame()
  const evaluate = main.evaluate.bind(main) as (work: unknown, argument?: unknown) => Promise<unknown>
  let isFirst = true
  main.evaluate = (async (work: unknown, argument?: unknown) => {
    const answer = await evaluate(work, argument)
    if (isFirst && Array.isArray(argument) && argument[1] === 'disarm') {
      isFirst = false
      const began = performance.now()
      const frame = `const frame = document.createElement('iframe'); frame.src = '/submit/first'; document.body.append(frame)`
      await page.goto(acting.site.url + given(`<script>setTimeout(() => { ${frame} }, 1000)</script>`), { waitUntil: 'commit' })
      const tookMs = performance.now() - began
      t.diagnostic(`the page came in ${Math.round(tookMs)} ms, ${tookMs < 100 ? 'while the guard left' : 'after that'}`)
    }
    return answer
  }) as Frame['evaluate']
  const calling = acting.act([click('#go'), wait(6_000)])
  await acting.answer(await askedFirst(acting), true)
  await calling
  assert.deepEqual([isFirst, acting.questions.length, paths(acting)], [false, 1, ['/posted']])
})

test('the form of a challenge that comes after the call goes out', async (t) => {
  const acting = await start(t, { arriveMs: 300, readyMs: 800 })
  const page = await acting.open(leadsTo('/late'))
  await page.route('**/late', async (route) => {
    await sleep(4_500)
    const body = `<form id="pass" method="post" action="/posted"><input type="hidden" name="pass" value="1"></form><script>${SIGN}; setTimeout(() => document.getElementById('pass').requestSubmit(), 200)</script>`
    await route.fulfill({ contentType: 'text/html', body: `<!doctype html><body>${body}` })
  })
  await acting.act([click('#go')])
  assert.ok(!page.url().endsWith('/late'))
  await waitFor('the challenge', () => page.url().endsWith('/late'))
  await waitFor('the page after it', () => page.url().endsWith('/posted'), 3_000)
  assert.equal((await acting.act([wait(1)], { challengeTimeoutMs: 1_000 })).title, 'Posted')
  assert.deepEqual([acting.questions, acting.site.posts.map(({ body }) => body)], [[], ['pass=1']])
})
