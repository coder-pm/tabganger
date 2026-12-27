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

/** Takes the form of the page away and sends a new one. */
const RENEW = `document.forms[0].remove(); document.body.insertAdjacentHTML('beforeend', ${JSON.stringify(FORM)}); document.forms[0].requestSubmit()`

/**
 * Takes the form away and sends a new one each time the user is asked, until the call is over. A question that has
 * less than `leastMs` left is let alone, so that it does not end in both ways at the same moment.
 */
async function renewAtEachQuestion(acting: Acting, page: Page, calling: Promise<unknown>, leastMs = 0): Promise<void> {
  let isOver = false
  const end = (): void => {
    isOver = true
  }
  void calling.then(end, end)
  for (let n = acting.questions.length; ; n++) {
    const question = await waitFor('the next question or the end of the call', () => acting.questions[n] ?? isOver)
    if (typeof question === 'boolean' || Date.parse(question.expiresAt) - Date.now() < leastMs) return
    await page.evaluate(RENEW)
  }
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

test('a wait ends with an element that was there right before a question and is gone after that', async (t) => {
  const acting = await start(t, { waitMs: 4_000 })
  const page = await acting.open(onGo('', FORM))
  const frame = page.mainFrame()
  const evaluate = frame.evaluate.bind(frame) as Evaluate
  let [hasLooked, isSent, isGone] = [false, false, false]
  // The element comes with the form right before a look for a held form. It goes after the first look that finds it,
  // before the engine has the answer.
  const wrap = (inner: Evaluate): Evaluate => async (work, argument) => {
    const isLook = String(work).includes('#between')
    if (isLook) hasLooked = true
    if (hasLooked && !isSent && Array.isArray(argument) && argument[1] === 'holds') {
      isSent = true
      await evaluate(`document.body.insertAdjacentHTML('beforeend', '<p id="between">Between</p>'); document.forms[0].requestSubmit()`)
    }
    const answer = await inner(work, argument)
    if (isLook && isSent && !isGone) {
      isGone = true
      await evaluate(`document.getElementById('between').remove()`)
    }
    return answer
  }
  frame.evaluate = wrap(evaluate) as Frame['evaluate']
  page.evaluate = wrap(page.evaluate.bind(page) as Evaluate) as Page['evaluate']
  const calling = acting.act([GO, { type: 'wait', selector: '#between' }], { timeoutMs: 12_000 })
  await acting.answer(await acting.question(), true)
  assert.deepEqual((await calling).results.map(({ submitted }) => submitted), [undefined, true])
  assert.deepEqual([isGone, acting.questions.length, acting.site.posts.length], [true, 1, 1])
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

test('a wait finds its text on the page that comes after a form that was allowed at its end', async (t) => {
  const acting = await start(t, { waitMs: 3_000 })
  const page = await acting.open(onGo('setTimeout(() => document.forms[0].requestSubmit(), 2400)', FORM))
  // The page with the text comes when the time of the wait is over.
  await page.route('**/posted', async (route) => {
    await sleep(1_800)
    await route.continue()
  })
  const calling = acting.act([GO, { type: 'wait', text: 'Posted' }])
  await acting.answer(await acting.question(), true)
  assert.deepEqual((await calling).results.map(({ submitted }) => submitted), [undefined, true])
  assert.deepEqual([acting.questions.length, acting.site.posts.length], [1, 1])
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
  await t.test('its frame of another site is on its way to a page that takes long to answer', async () => {
    const site = otherSite(acting)
    const page = await acting.openNext(onGo('', `<iframe src="${site}${given(FORM)}"></iframe>`))
    const frame = page.frames()[1]
    assert.ok(frame)
    const evaluate = frame.evaluate.bind(frame) as Evaluate
    let looks = 0
    let hasGone = false
    frame.evaluate = (async (work: unknown, argument?: unknown) => {
      const name: unknown = Array.isArray(argument) ? argument[1] : null
      // The first look is the one at the end of the click.
      if (name === 'holds' && ++looks === 2) await evaluate('document.forms[0].requestSubmit()')
      if (name === 'question' && !hasGone) {
        hasGone = true
        const asked = page.waitForRequest((request) => request.url().includes('/slow'))
        await evaluate(`void setTimeout(() => { location.href = '/slow?ms=3000' }, 0)`)
        await asked
        await page.evaluate(`void setTimeout(() => document.body.append('Arrived'), 4000)`)
      }
      return evaluate(work, argument)
    }) as Frame['evaluate']
    await acting.act([GO, WAIT], { timeoutMs: 12_000 })
    assert.ok(hasGone)
  })
  await t.test('its slow frame is inside of one that is on its way', async () => {
    const site = otherSite(acting)
    const page = await acting.openNext(onGo('', `<iframe src="${site}${given(`<iframe src="${given(FORM)}"></iframe>`)}"></iframe>`))
    const [, around, frame] = await waitFor('the inner frame', () => (page.frames().length === 3 ? page.frames() : null))
    assert.ok(around && frame)
    await frame.waitForSelector('form', { state: 'attached' })
    const evaluate = frame.evaluate.bind(frame) as Evaluate
    let looks = 0
    let isBusy = false
    frame.evaluate = (async (work: unknown, argument?: unknown) => {
      const name: unknown = Array.isArray(argument) ? argument[1] : null
      // The first look is the one at the end of the click.
      if (name === 'holds' && ++looks === 2) await evaluate('document.forms[0].requestSubmit()')
      const answer = await evaluate(work, argument)
      if (name === 'next' && !isBusy) {
        isBusy = true
        // The engine waits 2 seconds for the frame around and then 2 seconds for this one. The next page comes after that.
        const asked = page.waitForRequest((request) => request.url().includes('/slow'))
        await around.evaluate(`void setTimeout(() => { location.href = '/slow?ms=6500' }, 0)`)
        await asked
        await page.evaluate(`void setTimeout(() => document.body.append('Arrived'), 7500)`)
        // Not awaited: the browser has it before the next call of the engine.
        evaluate('for (const end = Date.now() + 5000; Date.now() < end;);').catch(() => {})
      }
      return answer
    }) as Frame['evaluate']
    await acting.act([GO, WAIT], { timeoutMs: 20_000 })
    assert.ok(isBusy)
  })
  await t.test('the page has taken its slow frame away', async () => {
    const page = await acting.openNext(onGo('', `<iframe src="${otherSite(acting)}${given(FORM)}"></iframe>`))
    const [main, frame] = page.frames()
    assert.ok(main && frame)
    const evaluate = frame.evaluate.bind(frame) as Evaluate
    const inMain = main.evaluate.bind(main) as Evaluate
    let looks = 0
    let isBusy = false
    let isAsked = false
    let isTaken = false
    frame.evaluate = (async (work: unknown, argument?: unknown) => {
      const name: unknown = Array.isArray(argument) ? argument[1] : null
      // The first look is the one at the end of the click.
      if (name === 'holds' && ++looks === 2) await evaluate('document.forms[0].requestSubmit()')
      if (name === 'question') isAsked = true
      const answer = await evaluate(work, argument)
      if (name === 'next' && !isBusy) {
        isBusy = true
        // Not awaited: the browser has it before the next call of the engine.
        evaluate('for (const end = Date.now() + 6000; Date.now() < end;);').catch(() => {})
      }
      return answer
    }) as Frame['evaluate']
    main.evaluate = (async (work: unknown, argument?: unknown) => {
      const name: unknown = Array.isArray(argument) ? argument[1] : null
      // The engine has waited 2 seconds for the frame and asks the page for its address now. The page takes the frame
      // away before it answers.
      if (name === 'address' && isAsked && !isTaken) {
        isTaken = true
        await inMain(`document.querySelector('iframe').remove(); document.body.append('Arrived')`)
        await waitFor('the frame is gone', () => frame.isDetached())
      }
      return inMain(work, argument)
    }) as Frame['evaluate']
    await acting.act([GO, WAIT], { timeoutMs: 12_000 })
    assert.ok(isTaken)
  })
  assert.deepEqual([acting.questions, acting.site.posts], [[], []])
})

test('a wait ends with an error when the frame of a form does not say in time what it wanted to send', async (t) => {
  const acting = await start(t)
  const rows: Array<[string, object, string]> = [
    ['in a wait for a text', { type: 'wait', text: 'Never' }, 'next'],
    ['in a wait for a time', { type: 'wait', ms: 2_500 }, 'next'],
    ['when only its address does not come', { type: 'wait', text: 'Never' }, 'question'],
  ]
  for (const [what, wait, last] of rows) {
    await t.test(what, async () => {
      const page = await acting.openNext(onGo('', `<iframe src="${otherSite(acting)}${given(FORM)}"></iframe>`))
      const frame = page.frames()[1]
      assert.ok(frame)
      const evaluate = frame.evaluate.bind(frame) as Evaluate
      let looks = 0
      let isBusy = false
      frame.evaluate = (async (work: unknown, argument?: unknown) => {
        const name: unknown = Array.isArray(argument) ? argument[1] : null
        // Held at a look of the wait. The first look is the one at the end of the click.
        if (name === 'holds' && ++looks === 2) await evaluate('document.forms[0].requestSubmit()')
        const answer = await evaluate(work, argument)
        if (name === last && !isBusy) {
          isBusy = true
          // Not awaited: the browser has it before the next call of the engine.
          evaluate('for (const end = Date.now() + 2600; Date.now() < end;);').catch(() => {})
        }
        return answer
      }) as Frame['evaluate']
      await acting.fails(409, 'approval_stale', [GO, wait], { timeoutMs: 12_000 })
      assert.ok(isBusy)
      assert.deepEqual([acting.questions, acting.site.posts], [[], []])
    })
  }
})

test('a wait ends with an error when the main page of an opened tab does not answer in time about a form', async (t) => {
  const acting = await start(t)
  const inFrame = given(`<iframe src="${otherSite(acting)}${given(FORM)}"></iframe>`)
  const rows: Array<[string, string, string]> = [
    ['the page has the form and its address does not come', given(FORM), 'question'],
    ['a frame of the page has the form and the address of the page does not come', inFrame, 'question'],
    ['the page has the form and its secret fields do not come', given(FORM), 'address'],
  ]
  for (const [what, address, last] of rows) {
    await t.test(what, async (t) => {
      const page = await acting.openNext(onGo(`open(${JSON.stringify(address)})`))
      const failed = acting.fails(409, 'approval_stale', [GO, { type: 'wait', text: 'Never' }], { timeoutMs: 12_000 })
      const tab = await waitFor('the tab', () => page.context().pages().find((one) => one !== page && one.url() === acting.site.url + address))
      t.after(() => tab.close())
      const frame = await waitFor('the frame of the form', () => tab.frames()[address === inFrame ? 1 : 0])
      await frame.waitForSelector('form', { state: 'attached' })
      // Until the click is over, so that the form is held in the wait.
      await sleep(1_500)
      let isBusy = false
      watchCalls(frame, (name) => {
        if (name !== last || isBusy) return
        isBusy = true
        // Not awaited: the browser has it before the next call of the engine.
        tab.evaluate('for (const end = Date.now() + 2600; Date.now() < end;);').catch(() => {})
      })
      await frame.evaluate('document.forms[0].requestSubmit()')
      await failed
      assert.ok(isBusy)
      assert.deepEqual([acting.questions, acting.site.posts], [[], []])
    })
  }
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

test('a question in a wait stays open when one look at its form fails', async (t) => {
  const acting = await start(t)
  const page = await acting.open(onGo('setTimeout(() => document.forms[0].requestSubmit(), 1000)', FORM))
  const frame = page.mainFrame()
  const evaluate = frame.evaluate.bind(frame) as Evaluate
  let looks = 0
  frame.evaluate = ((work: unknown, argument?: unknown) =>
    Array.isArray(argument) && argument[1] === 'asks' && ++looks === 1 ? Promise.reject(new Error('no answer')) : evaluate(work, argument)) as Frame['evaluate']
  const calling = acting.act([GO, { type: 'wait', text: 'Posted' }])
  const question = await acting.question()
  await waitFor('the look after the one that failed', () => looks > 1 || closed(acting).length > 0)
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
    const ended = closed(acting).length
    const page = await acting.openNext(leads(SENDS, 1_000))
    const failed = acting.fails(504, 'timeout', [GO, { type: 'wait', text: 'Never' }], { timeoutMs: 10_000 })
    await renewAtEachQuestion(acting, page, failed)
    assert.match((await failed).message, /did not get into this state/)
    const reasons = closed(acting).slice(ended).map(([, reason]) => reason)
    t.diagnostic(`${reasons.length} questions`)
    assert.ok(reasons.length >= 2 && reasons.every((reason) => reason === 'stale'), reasons.join())
  })
})

test('questions in a wait that are taken back share one time to answer', async (t) => {
  await t.test('the call ends when nobody has answered in that time', async (t) => {
    const acting = await start(t, { approvalMs: 4_000, waitMs: 5_000 })
    const page = await acting.open(leads(SENDS, 1_000))
    const failed = acting.fails(408, 'approval_timeout', [GO, { type: 'wait', text: 'Never' }])
    await renewAtEachQuestion(acting, page, failed, 1_200)
    await failed
    const reasons = closed(acting).map(([, reason]) => reason)
    t.diagnostic(reasons.join())
    assert.ok(reasons.length >= 3, reasons.join())
    assert.deepEqual([reasons.pop(), new Set(reasons), acting.site.posts], ['timeout', new Set(['stale']), []])
  })
  await t.test('the next question has the rest of it', async (t) => {
    const acting = await start(t)
    const page = await acting.open(leads(SENDS, 1_000))
    const denied = acting.fails(403, 'approval_denied', [GO, WAIT])
    await acting.question()
    await sleep(1_000)
    await page.evaluate(RENEW)
    const question = await acting.question(1)
    const leftMs = Date.parse(question.expiresAt) - Date.now()
    assert.ok(leftMs < DEFAULT_LIMITS.approvalMs - 900, `${leftMs} ms`)
    await acting.answer(question, false)
    await denied
  })
  await t.test('a yes starts it anew', async (t) => {
    const acting = await start(t, { approvalMs: 8_000 })
    const page = await acting.open(leads(SENDS, 1_000))
    await answersWith(page, [SENDING])
    const calling = acting.act([GO, { type: 'wait', text: 'Posted' }])
    // The first question of each round is open for 5 seconds, which is more than the time of one for both together.
    for (const asked of [0, 2]) {
      await acting.question(asked)
      await sleep(5_000)
      await page.evaluate(RENEW)
      await acting.answer(await acting.question(asked + 1), true)
    }
    assert.deepEqual((await calling).results.map(({ submitted }) => submitted), [undefined, true])
    assert.deepEqual([closed(acting).map(([, reason]) => reason), acting.site.posts.length], [['stale', 'stale'], 2])
  })
  await t.test('a yes to a press outside of a wait starts it anew too', async (t) => {
    const acting = await start(t)
    const add = `document.getElementById('box').innerHTML = ${JSON.stringify(FORM)}; document.querySelector('#box form').requestSubmit()`
    const html = `<form id="keep" method="post" action="/posted" target="inside"><input name="b" value="1"><button id="send">Send</button></form><iframe name="inside"></iframe><div id="box"></div>`
    const page = await acting.open(onGo(`setTimeout(() => { ${add} }, 1000)`, `${html}<script>document.getElementById('send').onclick = () => { setTimeout(() => { ${add} }, 1000) }</script>`))
    const denied = acting.fails(403, 'approval_denied', [GO, { type: 'wait', selector: '#one' }, { type: 'click', selector: '#send' }, { type: 'wait', selector: '#two' }])
    await acting.question()
    await sleep(3_000)
    await page.evaluate(`document.getElementById('box').innerHTML = '<p id="one">One</p>'`)
    await acting.answer(await acting.question(1), true)
    const question = await acting.question(2)
    const leftMs = Date.parse(question.expiresAt) - Date.now()
    assert.ok(leftMs > DEFAULT_LIMITS.approvalMs - 2_000, `${leftMs} ms`)
    await acting.answer(question, false)
    await denied
    assert.deepEqual([closed(acting).map(([, reason]) => reason), acting.site.posts.map(({ body }) => body)], [['stale'], ['b=1']])
  })
  await t.test('a call that names a time for its questions has that one', async (t) => {
    const acting = await start(t, { approvalMs: 2_000 })
    const page = await acting.open(leads(SENDS, 1_000))
    const calling = acting.act([GO, { type: 'wait', text: 'Posted' }], { approvalTimeoutMs: 8_000 })
    await acting.question()
    await sleep(1_500)
    await page.evaluate(RENEW)
    const question = await acting.question(1)
    await sleep(2_000)
    await acting.answer(question, true)
    assert.deepEqual((await calling).results.map(({ submitted }) => submitted), [undefined, true])
    assert.deepEqual([closed(acting).map(([, reason]) => reason), acting.site.posts.length], [['stale'], 1])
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
  // Counted and not timed: the wait looks for its element, once more right before the question and then asks about the
  // form of the page that came. With half a second between two looks for a held form it would look for the element many
  // times in between.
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
