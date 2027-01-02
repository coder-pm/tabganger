import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import type { CDPSession, Frame, Page as BrowserPage } from 'patchright'
import { isServiceFrame } from '../../src/challenge.ts'
import { EarlyGuard } from '../../src/early-guard.ts'
import type { Limits } from '../../src/limits.ts'
import { callPage } from '../../src/page-call.ts'
import { FIRST_KEY, TOOLS_KEY } from '../../src/page-tools.ts'
import { HELD_LOOK_MS } from '../../src/submits.ts'
import type { Acting, ActionsAnswer } from '../helpers/acting.ts'
import { startActing } from '../helpers/acting.ts'
import { captureLog } from '../helpers/log.ts'
import { playServices, SERVICES } from '../helpers/services.ts'
import { within } from '../../src/time.ts'
import type { Page } from '../helpers/user.ts'
import { waitFor } from '../helpers/wait.ts'
import { given } from '../site/server.ts'
import { CHAIN_END } from '../site/submit-pages.ts'

const click = (selector: string): object => ({ type: 'click', selector })
const start = (t: TestContext, limits: Partial<Limits> = {}): Promise<Acting> => startActing(t, { submitMs: 500, ...limits })
/** The same server under the name of another site. */
const otherSite = ({ site }: Acting): string => site.url.replace('127.0.0.1', 'localhost')
const childOf = (page: Page): Frame => {
  const frame = page.frames().find((one) => one.parentFrame() !== null)
  assert.ok(frame)
  return frame
}

/**
 * Clicks, waits for the question about the form at this address, checks that nothing went out and says no. `more` comes
 * after the click, for a form that can be sent when the click is over.
 */
async function isHeld(acting: Acting, selector: string, target: string, more: object[] = []): Promise<void> {
  const [asked, posts] = [acting.questions.length, acting.site.posts.length]
  const denied = acting.fails(403, 'approval_denied', [click(selector), ...more])
  const question = await acting.question(asked)
  await sleep(100)
  assert.deepEqual([question.summary.target, acting.site.posts.length], [target, posts])
  await acting.answer(question, false)
  await denied
  await sleep(100)
  assert.deepEqual([acting.questions.length, acting.site.posts.length], [asked + 1, posts])
}

/** Changes every session that is opened from here on. The engine and the test have the same browser context. */
function changeSessions(acting: Acting, change: (session: CDPSession, target: BrowserPage | Frame) => void): void {
  const context = acting.engine.context(acting.profileId)
  const open = context.newCDPSession.bind(context)
  context.newCDPSession = async (target) => {
    const session = await open(target)
    change(session, target)
    return session
  }
}

const REGISTER = 'Page.addScriptToEvaluateOnNewDocument'

/** Does this first whenever the engine registers a script for new documents. */
function beforeRegistering(session: CDPSession, work: () => Promise<void>): void {
  const send = session.send.bind(session) as (method: string, params?: object) => Promise<unknown>
  const changed = async (method: string, params?: object): Promise<unknown> => {
    if (method === REGISTER) await work()
    return send(method, params)
  }
  session.send = changed as CDPSession['send']
}

const isFrame = (target: BrowserPage | Frame): boolean => 'parentFrame' in target

type Evaluate = (work: unknown, argument?: unknown) => Promise<unknown>

/**
 * Does this before the engine calls a function of the page tools in the frame whose name begins so. Gets the number of
 * the call. Returns the way into the frame that goes past it.
 */
function beforeCalling(frame: Frame, name: string, work: (n: number) => unknown): Evaluate {
  const evaluate = frame.evaluate.bind(frame) as Evaluate
  let n = 0
  const changed: Evaluate = async (script, argument) => {
    if (Array.isArray(argument) && String(argument[1]).startsWith(name)) await work(++n)
    return evaluate(script, argument)
  }
  frame.evaluate = changed as Frame['evaluate']
  return evaluate
}

/** Whether the guard in the frame holds a form. */
const holds = async (evaluate: Evaluate): Promise<boolean> => (await evaluate(`globalThis[Symbol.for('${TOOLS_KEY}')]?.holds()`).catch(() => false)) === true

/** Keeps a call going until `finish`. */
const UNTIL_FINISH = { type: 'wait', selector: '#done' }
const finish = (page: Page): Promise<unknown> => page.evaluate(`document.body.insertAdjacentHTML('beforeend', '<p id="done">Done</p>')`)

/** Clicks and keeps the call going until this is so and a moment longer, however slow the page is. */
async function goUntil(acting: Acting, page: Page, what: string, isSo: () => boolean | Promise<boolean>): Promise<void> {
  const calling = acting.act([click('#go'), UNTIL_FINISH])
  // It is awaited below. Until then its failure belongs to nobody.
  calling.catch(() => {})
  await waitFor(what, isSo, 10_000)
  await sleep(200)
  await finish(page)
  await calling
}

/** The page at this address comes only when the function that this returns is called. */
async function hold(page: Page, address: string): Promise<() => void> {
  const { promise, resolve } = Promise.withResolvers<void>()
  await page.route(address, async (route) => {
    await promise
    await route.continue()
  })
  return resolve
}

for (const headless of [false, true]) {
  test(`a page that sends its form in its first script is asked about, ${headless ? 'without' : 'with'} a window`, async (t) => {
    const acting = await start(t)
    await acting.engine.ok({ type: 'profiles.update', profileId: acting.profileId, headless })
    const page = await acting.open('/submit')
    await page.evaluate(`document.getElementById('link').href = '/submit/first'`)
    await isHeld(acting, '#link', `${acting.site.url}/posted`)
  })
}

test('a frame that goes to a page that sends its form in its first script is asked about', async (t) => {
  const acting = await start(t)
  for (const [what, url] of [['of the same site', acting.site.url], ['of another site', otherSite(acting)]] as const) {
    await t.test(what, async () => {
      const page = await acting.open(given(`<iframe name="inside" src="${url}/"></iframe><a id="link" target="inside" href="${url}/submit/first">Go</a>`))
      await childOf(page).waitForLoadState()
      await isHeld(acting, '#link', `${url}/posted`)
    })
  }
})

/** A text with tags in a script of a page. */
const inScript = (text: string): string => JSON.stringify(text).replaceAll('<', '\\u003c')
/** Adds a frame with an address that is a script. The browser makes the document of the frame from its value. */
const addsScripted = (html: string): string => `const frame = document.createElement('iframe'); frame.src = 'javascript:' + encodeURIComponent(${inScript(JSON.stringify(html))}); document.body.append(frame);`
const POSTS = (url: string, form = ''): string => `<form method="post" action="${url}/posted" ${form}><input name="t" value="1"></form>`
const SENDS_FIRST = `<script>document.forms[0].requestSubmit()</script>`

/** Says no and then yes to the question about the form that a page sends after a click. It belongs to the last action. */
async function isAskedAbout(t: TestContext, acting: Acting, script: string, more: object[] = []): Promise<void> {
  const path = given(`<button id="go">Go</button><script>document.getElementById('go').onclick = () => { ${script} }</script>`)
  const target = `${acting.site.url}/posted`
  await t.test('no', async () => {
    await acting.open(path)
    await isHeld(acting, '#go', target, more)
  })
  await t.test('yes', async () => {
    await acting.open(path)
    const [asked, posts] = [acting.questions.length, acting.site.posts.length]
    const calling = acting.act([click('#go'), ...more])
    // It is awaited below. Until then its failure belongs to nobody.
    calling.catch(() => {})
    const question = await acting.question(asked)
    await sleep(100)
    assert.deepEqual([question.summary.target, acting.site.posts.length], [target, posts])
    await acting.answer(question, true)
    const { results } = await calling
    await waitFor('the post', () => acting.site.posts.length > posts)
    await sleep(200)
    assert.deepEqual([results.at(-1)?.submitted, acting.questions.length, acting.site.posts.length], [true, asked + 1, posts + 1])
  })
}

test('the user is asked about a form that the first script of a frame sends when the frame has a javascript address', async (t) => {
  const acting = await start(t)
  const adds = addsScripted(POSTS(acting.site.url) + SENDS_FIRST)
  // Late enough for the wait to have begun.
  await t.test('during a wait', (t) => isAskedAbout(t, acting, `setTimeout(() => { ${adds} }, 1500)`, [{ type: 'wait', ms: 3_000 }]))
  await t.test('after a click', (t) => isAskedAbout(t, acting, adds))
})

test('the user is asked about a form that the first script of a frame sends when the page has read the window of the frame', async (t) => {
  const acting = await start(t)
  const address = given(POSTS(acting.site.url) + SENDS_FIRST)
  await isAskedAbout(t, acting, `const frame = document.createElement('iframe'); frame.src = '${address}'; document.body.append(frame); window.inside = frame.contentWindow`)
})

test('the user is asked about a form that keeps its submit event to itself and that a frame sends while its document still loads', async (t) => {
  const acting = await start(t)
  const { url } = acting.site
  const later = `<script>setTimeout(() => document.forms[0].requestSubmit(), 300)</script><script src="${url}/slow?ms=1000"></script>`
  await isAskedAbout(t, acting, addsScripted(POSTS(url, 'onsubmit="event.stopPropagation()"') + later))
})

test('pages that follow each other quickly in one call and each send a form are all held', async (t) => {
  const acting = await start(t)
  for (const [what, url, more] of [['in the tab', null, ''], ['in the tab from site to site', null, '&sites'], ['in a frame of another site', otherSite(acting), '']] as const) {
    await t.test(what, async () => {
      const chain = `${url ?? ''}/submit/first/chain?n=1${more}`
      // Late enough for the wait to have begun, because the end of the click asks about what is held by then.
      const go = (where: string): string => given(`<button id="go">Go</button>${url ? `<iframe src="${url}/"></iframe>` : ''}<script>document.getElementById('go').onclick = () => setTimeout(() => { ${where} = '${chain}' }, 1500)</script>`)
      const page = await acting.openNext(go(url ? 'frames[0].location' : 'location'))
      const [asked, posts, visits] = [acting.questions.length, acting.site.posts.length, acting.site.asked.length]
      const chained = (): number => acting.site.asked.slice(visits).filter((path) => path === '/submit/first/chain').length
      const denied = acting.fails(403, 'approval_denied', [click('#go'), url ? { type: 'wait', ms: 6_000 } : { type: 'wait', selector: '#end' }], { timeoutMs: 30_000 })
      // It is awaited below. Until then its failure belongs to nobody.
      denied.catch(() => {})
      await waitFor('all pages', () => chained() === CHAIN_END)
      await waitFor('the last page', () => page.frames().some((frame) => frame.url().includes(`n=${CHAIN_END}`)))
      const closed = (): string[] => acting.engine.messages.flatMap((message) => (message.type === 'approval.closed' ? [message.requestId] : []))
      // One about a page before the last can still be open. It is taken back at the next look.
      await sleep(HELD_LOOK_MS + 200)
      const question = await waitFor('the open question', () => acting.questions.slice(asked).find(({ requestId }) => !closed().includes(requestId)))
      assert.equal(acting.site.posts.length, posts)
      await acting.answer(question, false)
      await denied
      await sleep(100)
      const questions = acting.questions.slice(asked)
      t.diagnostic(`${questions.length} questions`)
      assert.equal(questions.at(-1), question)
      assert.deepEqual(questions.slice(0, -1).filter(({ requestId }) => !closed().includes(requestId)), [])
      assert.deepEqual([chained(), acting.site.posts.length], [CHAIN_END, posts])
    })
  }
})

test('an action waits until the browser puts the guard into new pages', async (t) => {
  const acting = await start(t)
  const page = await acting.open('/submit')
  await page.evaluate(`document.getElementById('link').href = '/submit/first'`)
  changeSessions(acting, (session) => beforeRegistering(session, () => sleep(1_000)))
  await isHeld(acting, '#link', `${acting.site.url}/posted`)
})

test('an action waits until the browser puts the guard into new pages of a frame of another site', async (t) => {
  const acting = await start(t)
  const url = otherSite(acting)
  const page = await acting.open(given(`<iframe name="inside" src="${url}/"></iframe><a id="link" target="inside" href="${url}/submit/first">Go</a>`))
  await childOf(page).waitForLoadState()
  let slow = 0
  // Slower than a click and in time for the engine.
  changeSessions(acting, (session, target) => beforeRegistering(session, async () => {
    if (!isFrame(target)) return
    slow++
    await sleep(1_200)
  }))
  await isHeld(acting, '#link', `${url}/posted`, [{ type: 'wait', ms: 10_000 }])
  assert.ok(slow > 0)
})

test('new pages are held also while one guard takes over from another', async (t) => {
  const acting = await start(t)
  const page = await acting.open('/')
  const early = new EarlyGuard({ page, leaseMs: 60_000, isLeaving: () => false, warn: () => assert.fail('the browser took too long'), came: () => {} })
  early.use(1)
  await early.ready(10_000)
  for (let call = 2; call < 12; call++) {
    await page.evaluate(`{
      let [made, loaded] = [0, 0]
      document.title = ''
      const timer = setInterval(() => {
        const frame = document.createElement('iframe')
        frame.src = '/submit/first'
        frame.onload = () => { if (++loaded === 20) document.title = 'all' }
        document.body.append(frame)
        if (++made === 5) document.title = 'some'
        if (made === 20) clearInterval(timer)
      }, 4)
    }`)
    await waitFor('the first frames', async () => (await page.title()) !== '')
    early.use(call)
    await waitFor('all frames', async () => (await page.title()) === 'all')
  }
  await sleep(200)
  assert.equal(acting.site.asked.filter((path) => path === '/submit/first').length, 200)
  assert.deepEqual(acting.site.posts, [])
  await early.end()
})

test('a page that comes while the guard goes out for a challenge is held when another frame still holds a form', async (t) => {
  const acting = await start(t, { challengeGraceMs: 400, challengeLookMs: 50 })
  const page = await acting.open(
    given(`<button id="go">Go</button><form method="post" action="/posted"><input name="b" value="2"></form><script>document.getElementById('go').onclick = () => { document.title = 'Just a moment...' }</script>`),
  )
  const main = page.mainFrame()
  const evaluate = main.evaluate.bind(main) as (work: unknown, argument?: unknown) => Promise<unknown>
  let isFirst = true
  // The form of the page is sent after the last look at what is held and right before the guard goes out.
  main.evaluate = (async (work: unknown, argument?: unknown) => {
    if (isFirst && Array.isArray(argument) && argument[1] === 'disarm') {
      isFirst = false
      await evaluate(`document.forms[0].requestSubmit()`)
      await evaluate(`new Promise((resolve) => {
        const frame = document.createElement('iframe')
        frame.src = '/submit/first'
        frame.onload = resolve
        document.body.append(frame)
      })`)
    }
    return evaluate(work, argument)
  }) as Frame['evaluate']
  const denied = acting.fails(403, 'approval_denied', [click('#go'), { type: 'wait', ms: 3_000 }])
  const question = await acting.question()
  await sleep(200)
  assert.deepEqual([isFirst, acting.site.asked.includes('/submit/first'), acting.site.posts], [false, true, []])
  await acting.answer(question, false)
  await denied
})

test('a form that a service sends in a new frame while the guard goes out for a challenge goes out', async (t) => {
  const acting = await start(t, { challengeGraceMs: 400, challengeLookMs: 50, challengeMs: 20_000 })
  const posts = await playServices(acting, '')
  const page = await acting.open(
    given(`<iframe src="${SERVICES.reCAPTCHA}"></iframe><button id="go">Go</button><script>document.getElementById('go').onclick = () => { document.title = 'Just a moment...' }</script>`),
  )
  const service = childOf(page)
  await service.waitForLoadState()
  let wasHeld = false
  page.on('frameattached', (frame) => {
    const evaluate = beforeCalling(frame, 'disarm', async () => {
      await waitFor('the held form', () => holds(evaluate), 5_000)
      wasHeld = true
    })
  })
  beforeCalling(page.mainFrame(), 'disarm', async (n) => {
    if (n > 1) return
    await service.evaluate(`new Promise((resolve) => {
      const frame = document.createElement('iframe')
      const form = '<form method="post" action="https://www.google.com/recaptcha/inner"></form><script>document.forms[0].requestSubmit()</' + 'script>'
      frame.src = URL.createObjectURL(new Blob([form], { type: 'text/html' }))
      frame.onload = resolve
      document.body.append(frame)
    })`)
  })
  const calling = acting.act([click('#go'), { type: 'wait', ms: 1 }])
  // It is awaited below. Until then its failure belongs to nobody.
  calling.catch(() => {})
  await waitFor('the post', () => posts.length > 0, 10_000)
  await page.evaluate(`document.title = 'Cleared'`)
  await calling
  assert.deepEqual([wasHeld, posts, acting.questions], [true, ['/recaptcha/inner'], []])
})

test('a challenge page that comes while the user has the tab sends its form without a question', async (t) => {
  const acting = await start(t, { challengeGraceMs: 400, challengeLookMs: 50, challengeMs: 20_000 })
  const sign = `document.title = 'Just a moment...'`
  const page = await acting.open(given(`<button id="go">Go</button><script>document.getElementById('go').onclick = () => { ${sign} }</script>`))
  const calling = acting.act([click('#go'), { type: 'wait', ms: 1 }])
  await waitFor('the tab to go to the user', () => acting.engine.state.attention.length > 0)
  // The answer to the form is a page without the sign, so the call goes on after it.
  await page.goto(acting.site.url + given(`<script>${sign}</script><form method="post" action="/posted"></form><script>document.forms[0].requestSubmit()</script>`)).catch(() => {})
  await waitFor('the post', () => acting.site.posts.length === 1, 5_000)
  await calling
  assert.deepEqual(acting.questions, [])
})

test('the user can send every form after a call', async (t) => {
  const acting = await start(t, { submitMs: 50 })
  await t.test('of a page that comes as the call ends', async () => {
    const page = await acting.open('/submit')
    let isFirst = true
    // The new page can have the guard from its beginning, so the user can send only when it is out there too.
    let isOut = false
    const main = page.mainFrame()
    const evaluate = main.evaluate.bind(main) as Evaluate
    main.evaluate = (async (work: unknown, argument?: unknown) => {
      const isInNew = page.url().endsWith('/submit/summary')
      const answer = await evaluate(work, argument)
      if (isInNew && Array.isArray(argument) && argument[1] === 'disarm') isOut = true
      return answer
    }) as Frame['evaluate']
    // The page comes right before the engine takes the script out of the browser.
    changeSessions(acting, (session) => {
      let hasScript = false
      beforeRegistering(session, () => Promise.resolve(void (hasScript = true)))
      const detach = session.detach.bind(session)
      session.detach = async () => {
        if (hasScript && isFirst) {
          isFirst = false
          await page.goto(`${acting.site.url}/submit/summary`)
        }
        return detach()
      }
    })
    await acting.act([click('#agree')])
    await page.waitForURL('**/submit/summary')
    await waitFor('the end of the guard', () => isOut)
    assert.equal(isFirst, false)
    await page.click('#save')
    await waitFor('the post', () => acting.site.posts.length === 1, 2_000)
  })
  await t.test('also of a page that sends one in its first script', async () => {
    const page = await acting.open('/submit')
    await acting.act([click('#agree')])
    await page.goto(`${acting.site.url}/submit/first`).catch(() => {})
    await waitFor('the post', () => acting.site.posts.length === 2, 2_000)
  })
})

/** The button takes the tab after `ms` to the page that sends its form in its first script. */
const leavesLate = (ms: number): string => given(`<button id="go">Go</button><script>document.getElementById('go').onclick = () => setTimeout(() => { location.href = '/submit/first' }, ${ms})</script>`)

/** Pages at this address take this long to come. */
async function delay(page: Page, address: string, ms: number): Promise<void> {
  await page.route(address, async (route) => {
    await sleep(ms)
    await route.continue()
  })
}

test('the last action waits for a page that the tab leaves for a moment later and asks about its form', async (t) => {
  const acting = await start(t)
  for (const allow of [true, false]) {
    await t.test(allow ? 'yes' : 'no', async () => {
      const [asked, posts] = [acting.questions.length, acting.site.posts.length]
      await delay(await acting.open(leavesLate(300)), '**/submit/first', 1_000)
      const calling = acting.agent.call('POST', `/tabs/${acting.tabId}/actions`, { body: { actions: [click('#go')] } })
      await acting.answer(await acting.question(asked), allow)
      const { status, body } = await calling
      if (allow) assert.equal((body as { results?: Array<{ submitted?: boolean }> }).results?.[0]?.submitted, true)
      if (allow) await waitFor('the post', () => acting.site.posts.length > posts)
      await sleep(200)
      assert.deepEqual([status, acting.questions.length, acting.site.posts.length], [allow ? 200 : 403, asked + 1, posts + (allow ? 1 : 0)])
    })
  }
})

test('a wait asks about the form of a page that comes while it runs', async (t) => {
  // The click is over before the tab leaves, so that the form belongs to the wait.
  const acting = await start(t, { reactMs: 20 })
  const text = { type: 'wait', text: 'Posted' }
  for (const [leaveMs, answerMs, allow] of [[300, 100, true], [300, 1_000, true], [600, 100, true], [300, 100, false]] as const) {
    await t.test(`${leaveMs} ms after the click, answered after ${answerMs} ms, ${allow ? 'yes' : 'no'}`, async () => {
      const [asked, posts] = [acting.questions.length, acting.site.posts.length]
      await delay(await acting.open(leavesLate(leaveMs)), '**/submit/first', answerMs)
      const actions = [click('#go'), text]
      const calling = allow ? acting.act(actions, { timeoutMs: 20_000 }) : acting.fails(403, 'approval_denied', actions, { timeoutMs: 20_000 })
      await acting.answer(await acting.question(asked), allow)
      const ended = await calling
      if (allow) assert.deepEqual((ended as ActionsAnswer).results.map(({ submitted }) => submitted), [undefined, true])
      if (allow) await waitFor('the post', () => acting.site.posts.length > posts)
      await sleep(200)
      assert.deepEqual([acting.questions.length, acting.site.posts.length], [asked + 1, posts + (allow ? 1 : 0)])
    })
  }
  await t.test('for a time', async () => {
    const [asked, posts] = [acting.questions.length, acting.site.posts.length]
    await acting.open(leavesLate(300))
    // The question comes long before the end of the wait.
    const denied = acting.fails(403, 'approval_denied', [click('#go'), { type: 'wait', ms: 30_000 }], { timeoutMs: 60_000 })
    await acting.answer(await acting.question(asked), false)
    await denied
    assert.equal(acting.site.posts.length, posts)
  })
  await t.test('for the load of a page that sends its form before that', async () => {
    const [asked, posts] = [acting.questions.length, acting.site.posts.length]
    const next = given(`<img src="/silent"><form method="post" action="/posted"></form><script>setTimeout(() => document.forms[0].requestSubmit(), 500)</script>`)
    await acting.open(given(`<a id="go" href="${next}">Go</a>`))
    const calling = acting.act([click('#go'), { type: 'wait', for: 'load' }], { timeoutMs: 20_000 })
    await acting.answer(await acting.question(asked), true)
    const { results, title } = await calling
    assert.deepEqual([results.map(({ submitted }) => submitted), title, acting.site.posts.length], [[undefined, true], 'Posted', posts + 1])
  })
})

test('the next page of a tab that the call has opened is asked about when it sends its form in its first script', async (t) => {
  const acting = await start(t)
  for (const [what, url] of [['of the same site', acting.site.url], ['of another site', otherSite(acting)]] as const) {
    await t.test(what, async () => {
      const asked = acting.questions.length
      // Late enough for the engine to have the tab by then.
      const first = given(`<script>setTimeout(() => { location.href = '${url}/submit/first' }, 1500)</script>`)
      await acting.open(given(`<button id="go">Go</button><script>document.getElementById('go').onclick = () => { open("${first}") }</script>`))
      const denied = acting.fails(403, 'approval_denied', [click('#go'), { type: 'wait', ms: 30_000 }], { timeoutMs: 60_000 })
      const question = await acting.question(asked)
      assert.equal(question.summary.target, `${url}/posted`)
      await acting.answer(question, false)
      await denied
      assert.deepEqual(acting.site.posts, [])
    })
  }
})

test('a page that is on its way at the end of the guard sends its form in its first script', async (t) => {
  const acting = await start(t)
  for (const [what, url] of [['of the same site', acting.site.url], ['of another site', otherSite(acting)]] as const) {
    await t.test(what, async () => {
      const page = await acting.open('/')
      const early = new EarlyGuard({ page, leaseMs: 60_000, isLeaving: () => false, warn: () => assert.fail('the browser took too long'), came: () => {} })
      early.use(1)
      await early.ready(10_000)
      const posts = acting.site.posts.length
      const release = await hold(page, '**/submit/first')
      const leaving = page.waitForRequest('**/submit/first')
      await page.evaluate(`void setTimeout(() => { location.href = '${url}/submit/first' })`)
      await leaving
      await early.end()
      release()
      await waitFor('the post', () => acting.site.posts.length === posts + 1, 10_000)
    })
  }
})

/** A call ends while its tab is on its way to a page that sends its form in its first script. The page comes when the function that this returns is called. */
async function endsBeforePage(acting: Acting): Promise<{ page: Page; release: () => void }> {
  const page = await acting.open('/submit')
  await page.evaluate(`document.getElementById('link').href = '/submit/first'`)
  const release = await hold(page, '**/submit/first')
  await acting.act([click('#link')])
  assert.match(page.url(), /\/submit$/)
  return { page, release }
}

test('a page that comes while the guard stays after the call does not send its form and nobody is asked', async (t) => {
  const acting = await start(t, { arriveMs: 500 })
  const { page, release } = await endsBeforePage(acting)
  release()
  await page.waitForURL('**/submit/first')
  await sleep(1_500)
  assert.deepEqual([acting.site.posts, acting.questions], [[], []])
})

test('a page that comes when the guard is gone after the call sends its form in its first script and nobody is asked', async (t) => {
  const stayMs = 200
  const acting = await start(t, { arriveMs: 500, stayMs })
  const { release } = await endsBeforePage(acting)
  await sleep(stayMs + 1_000)
  release()
  await waitFor('the post', () => acting.site.posts.length === 1, 10_000)
  assert.deepEqual(acting.questions, [])
})

test('a page that the engine does not reach holds a form only for a while', async (t) => {
  const leaseMs = 4_000
  const acting = await start(t, { submitMs: 50, guardLeaseMs: leaseMs })
  const page = await acting.open(given(`<iframe name="inside" src="/"></iframe><a id="link" target="inside" href="/submit/frame">Go</a>`))
  const frame = childOf(page)
  // The engine does not hear of this frame any more.
  const [frames, emit] = [page.frames.bind(page), (page as unknown as NodeJS.EventEmitter).emit.bind(page)]
  page.frames = () => frames().filter((one) => one !== frame)
  Object.assign(page, { emit: (name: string, ...args: unknown[]) => args[0] !== frame && emit(name, ...args) })
  await acting.act([click('#link')])
  await frame.waitForURL('**/submit/frame')
  await frame.click('#send')
  await sleep(200)
  const age = await frame.evaluate<number>('performance.now()')
  if (age < leaseMs) assert.deepEqual(acting.site.posts, [])
  // The time of the guard begins a little after the document, so its end is found by its effect.
  await waitFor(
    'the post',
    async () => {
      await frame.click('#send', { timeout: 2_000 }).catch(() => {})
      await sleep(250)
      return acting.site.posts.length > 0
    },
    leaseMs + 10_000,
  )
  assert.equal(acting.site.posts.length, 1)
})

test('a page that the browser has loaded ahead and that sends its form when it is shown is asked about', async (t) => {
  const acting = await start(t)
  const isAhead = (): boolean => acting.site.asked.includes('/submit/later')
  // The browser decides by itself whether it loads a page ahead. With little free memory it does not.
  for (let n = 0; n < 3 && !isAhead(); n++) {
    await acting.openNext('/submit/ahead')
    await waitFor('the page that is loaded ahead', isAhead, 5_000).catch(() => {})
  }
  if (!isAhead()) return t.skip('the browser did not load the page ahead')
  const ahead = acting.site.headers[acting.site.asked.indexOf('/submit/later')]
  assert.match(String(ahead?.['sec-purpose']), /prerender/)
  await isHeld(acting, '#link', `${acting.site.url}/posted`)
})

test('nothing is put into a new page in the frame of a service', async (t) => {
  const acting = await start(t)
  const posts = await playServices(acting, `<form method="post" action="/recaptcha/sent"></form><script>if (location.search.includes('send')) document.forms[0].requestSubmit()</script>`)
  const page = await acting.open(
    given(`<iframe src="${SERVICES.reCAPTCHA}"></iframe><button id="go">Go</button><button id="send">Send</button><script>
      for (const [id, query] of [['go', '&n=2'], ['send', '&send']]) document.getElementById(id).onclick = () => { document.querySelector('iframe').src = '${SERVICES.reCAPTCHA}' + query }
    </script>`),
  )
  await childOf(page).waitForLoadState()
  await acting.act([click('#go'), { type: 'wait', ms: 500 }])
  assert.match(childOf(page).url(), /n=2/)
  for (const key of [TOOLS_KEY, FIRST_KEY]) assert.equal(await childOf(page).evaluate(`Symbol.for('${key}') in globalThis`), false, key)
  await acting.act([click('#send'), { type: 'wait', ms: 500 }])
  assert.deepEqual([posts, acting.questions], [['/recaptcha/sent'], []])
})

test('a form that a frame inside of one of a service sends in its first moment goes out', async (t) => {
  const acting = await start(t)
  const form = `<form method="post" action="https://www.google.com/recaptcha/inner"></form>`
  const first = `${form}<script>document.forms[0].requestSubmit()<\\/script>`
  const kinds = {
    blank: `const frame = document.createElement('iframe'); document.body.append(frame); const inside = frame.contentDocument; inside.body.innerHTML = '${form}'; inside.forms[0].requestSubmit()`,
    'blank and loaded': `addEventListener('load', () => { const inside = frames[0].document; inside.body.innerHTML = '${form}'; inside.forms[0].requestSubmit() }); document.body.append(document.createElement('iframe'))`,
    srcdoc: `const frame = document.createElement('iframe'); frame.srcdoc = '${first}'; document.body.append(frame)`,
    // These have the guard from their beginning, until the engine takes it out.
    blob: `const frame = document.createElement('iframe'); frame.src = URL.createObjectURL(new Blob(['${first}'], { type: 'text/html' })); document.body.append(frame)`,
    data: `const frame = document.createElement('iframe'); frame.src = 'data:text/html,' + encodeURIComponent('${first}'); document.body.append(frame)`,
    'same site': `const frame = document.createElement('iframe'); frame.src = 'https://www.google.com/other?first'; document.body.append(frame)`,
  }
  const own = `if (location.search === '?first') { document.body.innerHTML = '${form}'; document.forms[0].requestSubmit() }`
  const posts = await playServices(acting, `<body><script>${own}; const kinds = ${JSON.stringify(kinds).replaceAll('</', '<\\/')}; const kind = new URLSearchParams(location.search).get('kind'); if (kind) (0, eval)(kinds[kind])</script>`)
  for (const kind of Object.keys(kinds)) {
    await t.test(kind, async () => {
      posts.length = 0
      const page = await acting.open(
        given(`<iframe src="${SERVICES.reCAPTCHA}"></iframe><button id="go">Go</button><script>document.getElementById('go').onclick = () => { document.querySelector('iframe').src = '${SERVICES.reCAPTCHA}&kind=${kind}' }</script>`),
      )
      await childOf(page).waitForLoadState()
      await goUntil(acting, page, 'the post', () => posts.length > 0)
      assert.deepEqual([posts, acting.questions], [['/recaptcha/inner'], []])
    })
  }
})

/** A page with a frame of a service. After a click that one gets a frame of its own with this document, at a `blob:` address or at one of the site of the service. */
async function openInner(acting: Acting, kind: 'blob' | 'same site', html: string): Promise<{ page: Page; posts: Array<{ path: string; body: string | null }> }> {
  const posts: Array<{ path: string; body: string | null }> = []
  const text = JSON.stringify(html).replaceAll('</', '<\\/')
  const src = kind === 'blob' ? `URL.createObjectURL(new Blob([${text}], { type: 'text/html' }))` : `'/other'`
  const page = await acting.openNext(given(`<iframe src="${SERVICES.reCAPTCHA}"></iframe><button id="go">Go</button><script>document.getElementById('go').onclick = () => { document.querySelector('iframe').src = '${SERVICES.reCAPTCHA}&go' }</script>`))
  await page.route('https://www.google.com/**', async (route) => {
    const [request, answer] = [route.request(), (body: string) => route.fulfill({ contentType: 'text/html', body: `<!doctype html><title>Box</title>${body}` })]
    const { pathname, search } = new URL(request.url())
    if (request.method() === 'POST') posts.push({ path: pathname, body: request.postData() })
    else if (pathname === '/other') return answer(html)
    return answer(search.endsWith('&go') ? `<body><script>const frame = document.createElement('iframe'); frame.src = ${src}; document.body.append(frame)</script>` : '')
  })
  await childOf(page).waitForLoadState()
  return { page, posts }
}

test('a form of a service goes out as it is when the guard leaves its frame', async (t) => {
  const acting = await start(t)
  await playServices(acting, '')
  // Its answer has a window of its own, because it would end the way of the other form.
  const next = '</form><form method="post" action="https://www.google.com/recaptcha/next" target="to"><input name="v" value="2"></form><iframe name="to"></iframe>'
  const [button, other] = ['<button name="b" value="2">Go</button>', '<button name="b" value="2" formaction="https://www.google.com/recaptcha/other">Go</button>']
  const sent = { path: '/recaptcha/inner', body: 'v=1' }
  const cases: Array<[string, string, string, object[]]> = [
    ['without a change', button, `form.requestSubmit()`, [sent]],
    ['with its button', button, `button.click()`, [{ path: '/recaptcha/inner', body: 'v=1&b=2' }]],
    ['with a button that names another address', other, `button.click()`, [{ path: '/recaptcha/other', body: 'v=1&b=2' }]],
    ['sent without a button that is disabled then', button, `form.requestSubmit(); button.disabled = true`, [sent]],
    // The data of the button is not in it.
    ['with a button that is disabled after a script has sent it', button, `form.requestSubmit(button); button.disabled = true`, [sent]],
    ['with a button that is disabled after its click', button, `button.click(); button.disabled = true`, [sent]],
    // It does not go to the address of the button.
    ['with a button that is taken out of it after its click', other, `button.click(); button.remove()`, [sent]],
    ['that is taken out of the page before the next one', next, `form.requestSubmit(); document.forms[1].requestSubmit(); form.remove()`, [{ path: '/recaptcha/next', body: 'v=2' }]],
  ]
  for (const kind of ['blob', 'same site'] as const) {
    for (const [what, its, script, expected] of cases) {
      await t.test(`${kind}, a form ${what}`, async () => {
        const { page, posts } = await openInner(acting, kind, `<form method="post" action="https://www.google.com/recaptcha/inner"><input name="v" value="1">${its}</form><script>const [form] = document.forms; const button = document.querySelector('button'); ${script}</script>`)
        await goUntil(acting, page, 'the post', () => posts.length > 0)
        assert.deepEqual([posts, acting.questions], [expected, []])
      })
    }
    for (const [what, its, script] of [
      ['with a required field that the service empties', '', `form.requestSubmit(); form.elements.v.value = ''`],
      // The engine sends these two without their button, which the browser checks in the same way.
      ['with a required field that the service empties and without its button', button, `button.click(); button.remove(); form.elements.v.value = ''`],
      ['that the service stops itself and without its button', button, `button.click(); button.remove(); form.addEventListener('submit', (event) => event.preventDefault())`],
    ] as const) {
      await t.test(`${kind}, a form ${what}`, async () => {
        const { page, posts } = await openInner(acting, kind, `<form method="post" action="https://www.google.com/recaptcha/inner"><input name="v" value="1" required>${its}</form><script>const [form] = document.forms; const button = document.querySelector('button'); ${script}</script>`)
        const { promise: seen, resolve: letGo } = Promise.withResolvers<void>()
        let inside: Evaluate | null = null
        page.on('frameattached', (frame) => {
          // No post tells that the engine has let the form go, so that waits until the test has seen the form held.
          inside ??= beforeCalling(frame, 'disarm', () => seen)
        })
        await goUntil(acting, page, 'the held form', () => inside !== null && holds(inside))
        const evaluate = await waitFor('the inner frame', () => inside)
        assert.equal(await holds(evaluate), true)
        letGo()
        await waitFor('the release', async () => !(await holds(evaluate)), 5_000)
        await sleep(200)
        assert.deepEqual([posts, acting.questions], [[], []])
      })
    }
  }
})

test('all forms that a service sends in its first moment go out and a later one is not held', async (t) => {
  const acting = await start(t)
  await playServices(acting, '')
  // Each has a window of its own, because one answer would end the way of the other forms.
  const forms = ['one', 'two', 'three'].map((name) => `<form id="${name}" method="post" action="https://www.google.com/recaptcha/${name}" target="to-${name}"></form><iframe name="to-${name}"></iframe>`).join('')
  const send = (name: string): string => `document.getElementById('${name}').requestSubmit()`
  const { page, posts } = await openInner(acting, 'blob', `${forms}<script>${send('one')}; ${send('two')}; setTimeout(() => ${send('three')}, 1200)</script>`)
  await goUntil(acting, page, 'all posts', () => posts.length > 2)
  assert.deepEqual([posts.map(({ path }) => path).sort(), acting.questions], [['/recaptcha/one', '/recaptcha/three', '/recaptcha/two'], []])
})

/** Two forms, each with a window of its own for the answer. */
const TWO_FORMS = given(['one', 'two'].map((name) => `<form id="${name}" method="post" action="/posted" target="to-${name}"><input name="${name}"></form><iframe name="to-${name}"></iframe>`).join(''))
const sendIn = (page: Page, id: string): Promise<unknown> => page.evaluate(`document.getElementById('${id}').requestSubmit()`)

test('held forms are let go for a service only in the document at the address that the engine names', async (t) => {
  const acting = await start(t)
  for (const [what, call, change, isRight] of [
    ['another address', 1, (address: string) => `${address}&n=2`, false],
    ['the guard of a later call', 0, (address: string) => address, false],
    ['the same address', 1, (address: string) => address, true],
    ['the same address with another hash', 1, (address: string) => `${address}#there`, true],
  ] as const) {
    await t.test(what, async () => {
      const page = await acting.openNext(TWO_FORMS)
      const main = page.mainFrame()
      const posts = acting.site.posts.length
      await page.evaluate(`location.hash = 'here'`)
      await callPage(main, 'arm', 1, Date.now() + 60_000)
      await sendIn(page, 'one')
      assert.equal(await callPage(main, 'holds'), true)
      assert.equal(await callPage(main, 'disarmService', call, change(page.url().split('#')[0] ?? '')), isRight)
      assert.equal(await callPage(main, 'holds'), !isRight)
      await sendIn(page, 'two')
      if (isRight) await waitFor('both posts', () => acting.site.posts.length === posts + 2, 5_000)
      else await sleep(300)
      assert.equal(acting.site.posts.length, posts + (isRight ? 2 : 0))
    })
  }
})

test('a form that can not be sent does not keep the next one of a service back', async (t) => {
  const acting = await start(t)
  const page = await acting.open(TWO_FORMS)
  const main = page.mainFrame()
  await callPage(main, 'arm', 1, Date.now() + 60_000)
  await sendIn(page, 'one')
  await sendIn(page, 'two')
  // No page can do this, because the functions of the engine have a world of their own.
  await main.evaluate(`{
    const { requestSubmit } = HTMLFormElement.prototype
    HTMLFormElement.prototype.requestSubmit = function (...args) {
      if (this.id === 'one') throw new Error('not this one')
      return requestSubmit.apply(this, args)
    }
  }`)
  assert.equal(await callPage(main, 'disarmService', 1, page.url()), true)
  await waitFor('the post', () => acting.site.posts.length > 0, 5_000)
  await sleep(200)
  assert.deepEqual(acting.site.posts, [{ path: '/posted', body: 'two=' }])
})

test('a page of the site that follows a service in a frame is asked about when the engine lets the service go late', async (t) => {
  const acting = await start(t)
  await playServices(acting, '')
  const form = `<form method="post" action="${acting.site.url}/posted"></form><script>document.forms[0].requestSubmit()</script>`
  for (const [what, next] of [
    ['blob', `URL.createObjectURL(new Blob([${JSON.stringify(form).replaceAll('</', '<\\/')}], { type: 'text/html' }))`],
    ['a path of the site', JSON.stringify(given(form))],
  ] as const) {
    await t.test(what, async () => {
      const page = await acting.openNext(given(`<iframe src="/"></iframe><button id="go">Go</button><script>document.getElementById('go').onclick = () => { document.querySelector('iframe').src = '${SERVICES.reCAPTCHA}' }</script>`))
      const frame = childOf(page)
      await frame.waitForLoadState()
      const asked = acting.questions.length
      let wasLate = false
      const evaluate = beforeCalling(frame, 'disarm', async (n) => {
        if (n > 1) return
        // The browser can drop the way to the next page when the one before is still loading.
        await frame.waitForLoadState()
        await page.evaluate(`document.querySelector('iframe').src = ${next}`)
        // The engine can have taken the form for its question already.
        await waitFor('the held form', () => acting.questions.length > asked || holds(evaluate), 5_000)
        wasLate = true
      })
      await isHeld(acting, '#go', `${acting.site.url}/posted`, [{ type: 'wait', ms: 10_000 }])
      assert.equal(wasLate, true)
    })
  }
})

/** Changes the address of a document that stays. */
const MOVES = `history.replaceState('', '', '/moved')`
const INNER_FORM = `<form method="post" action="https://www.google.com/recaptcha/inner"></form>`

test('a form of a service goes out when its frame has changed its own address before the engine gets there', async (t) => {
  const acting = await start(t)
  await playServices(acting, '')
  const { page, posts } = await openInner(acting, 'same site', `${INNER_FORM}<script>${MOVES}; document.forms[0].requestSubmit()</script>`)
  let wasLate = false
  page.on('frameattached', (frame) => {
    beforeCalling(frame, 'disarm', async (n) => {
      if (n > 1) return
      // So only the call for the second address can let the form go.
      await waitFor('the post', () => posts.length > 0, 5_000)
      wasLate = true
    })
  })
  await goUntil(acting, page, 'the post', () => posts.length > 0)
  assert.deepEqual([wasLate, posts.map(({ path }) => path), acting.questions], [true, ['/recaptcha/inner'], []])
})

test('a form of a service goes out when its frame changes its own address after the call', async (t) => {
  const acting = await start(t)
  await playServices(acting, '')
  const { page, posts } = await openInner(acting, 'same site', `${INNER_FORM}<script>document.forms[0].requestSubmit()</script>`)
  const { promise: moved, resolve: move } = Promise.withResolvers<void>()
  let inside: Evaluate | null = null
  page.on('frameattached', (frame) => {
    inside ??= beforeCalling(frame, 'disarm', (n) => (n === 1 ? moved : undefined))
  })
  await goUntil(acting, page, 'the held form', () => inside !== null && holds(inside))
  const evaluate = await waitFor('the inner frame', () => inside)
  assert.deepEqual([await holds(evaluate), posts], [true, []])
  await evaluate(MOVES)
  move()
  await waitFor('the post', () => posts.length > 0, 5_000)
  await sleep(200)
  assert.deepEqual([posts.map(({ path }) => path), acting.questions], [['/recaptcha/inner'], []])
})

test('a frame that goes to a service while it gets the guard does not have it there', async (t) => {
  const acting = await start(t)
  const posts = await playServices(acting, `<form method="post" action="/recaptcha/sent"></form>`)
  const page = await acting.open(given('<iframe src="/"></iframe>'))
  const frame = childOf(page)
  await frame.waitForLoadState()
  let going: Promise<unknown> | null = null
  const late: string[] = []
  const go = async (): Promise<void> => {
    await page.evaluate(`document.querySelector('iframe').src = '${SERVICES.reCAPTCHA}'`)
    await waitFor('the page of the service', () => isServiceFrame(frame), 5_000)
    await frame.waitForLoadState()
  }
  const evaluate = beforeCalling(frame, 'arm', async () => {
    if (going && isServiceFrame(frame)) return void late.push('arm')
    await (going ??= go())
    throw new Error('Execution context was destroyed')
  })
  const search = frame.$$eval.bind(frame) as (...args: unknown[]) => Promise<unknown>
  frame.$$eval = ((...args: unknown[]) => {
    if (isServiceFrame(frame)) late.push('$$eval')
    return search(...args)
  }) as Frame['$$eval']
  const calling = acting.act([UNTIL_FINISH])
  await waitFor('the page of the service', () => isServiceFrame(frame), 10_000)
  // Longer than the engine takes for the next tries.
  await sleep(1_000)
  await evaluate('document.forms[0].requestSubmit()')
  await waitFor('the post', () => posts.length > 0, 5_000)
  await finish(page)
  await calling
  assert.deepEqual([late, posts, acting.questions], [[], ['/recaptcha/sent'], []])
})

test('a blank document that the page around puts into the frame of a service has the guard from its beginning', async (t) => {
  const acting = await start(t)
  await playServices(acting, '<iframe></iframe>')
  const page = await acting.open(given(`<iframe src="${SERVICES.reCAPTCHA}"></iframe><button id="go">Go</button><script>document.getElementById('go').onclick = () => { frames[0].frames[0].location = 'about:blank' }</script>`))
  const inner = (): Frame => {
    const frame = page.frames().find((one) => one.parentFrame()?.parentFrame())
    assert.ok(frame)
    return frame
  }
  const canRead = (): Promise<boolean> => page.evaluate<boolean>(`(() => { try { return Boolean(frames[0].frames[0].document) } catch { return false } })()`)
  await childOf(page).waitForLoadState()
  assert.equal(await canRead(), false)
  // The frame has its process before the call begins.
  await page.evaluate(`frames[0].frames[0].location = 'about:blank'`)
  await waitFor('the document of the page', canRead)
  assert.equal(await inner().evaluate(`Symbol.for('${TOOLS_KEY}') in globalThis`), false)
  await acting.act([click('#go'), { type: 'wait', ms: 500 }])
  assert.equal(await canRead(), true)
  for (const key of [TOOLS_KEY, FIRST_KEY]) assert.equal(await inner().evaluate(`Symbol.for('${key}') in globalThis`), true, key)
})

test('a frame of another site that hangs gets no warning', async (t) => {
  const log = captureLog(t)
  const acting = await start(t)
  const page = await acting.open(given(`<iframe src="${otherSite(acting)}/loop?ms=0"></iframe><button id="go" type="button" onclick="document.title = 'clicked'">Go</button>`))
  const frame = childOf(page)
  await waitFor('the frame to hang', async () => !(await within(frame.evaluate('1'), 500)))
  await acting.act([click('#go'), { type: 'wait', ms: 3_000 }])
  assert.equal(await page.title(), 'clicked')
  assert.doesNotMatch(log(), /did not take the guard/)
})

test('a call that begins while the tab is on its way to a page gets no warning', async (t) => {
  const log = captureLog(t)
  const acting = await start(t)
  const page = await acting.open('/')
  // Longer than the engine waits for the browser.
  await delay(page, '**/submit', 6_000)
  const leaving = page.waitForRequest('**/submit')
  await page.evaluate(`void setTimeout(() => { location.href = '/submit' })`)
  await leaving
  await acting.act([{ type: 'wait', ms: 5_000 }])
  assert.match(page.url(), /\/submit$/)
  assert.doesNotMatch(log(), /did not take the guard/)
})

test('actions work and there is one warning when the browser does not take the guard for new pages', async (t) => {
  const log = captureLog(t)
  const acting = await start(t)
  const page = await acting.open(given(`<iframe src="${otherSite(acting)}/"></iframe><button id="go" type="button" onclick="document.title = 'clicked'">Go</button><form method="post" action="/posted"><button id="save">Save</button></form>`))
  changeSessions(acting, (session) => beforeRegistering(session, () => Promise.reject(new Error(`Protocol error (${REGISTER}): Not allowed`))))
  await acting.act([click('#go'), click('#go')])
  assert.equal(await page.title(), 'clicked')
  assert.equal(log().match(/did not take the guard for new pages/g)?.length, 1)
  const denied = acting.fails(403, 'approval_denied', [click('#save')])
  await acting.answer(await acting.question(), false)
  await denied
  assert.deepEqual(acting.site.posts, [])
})

test('there is one warning when the browser does not answer about the guard for new pages of a page that has loaded', async (t) => {
  const log = captureLog(t)
  const acting = await start(t)
  const page = await acting.open(given(`<button id="go" type="button" onclick="document.title += 'clicked'">Go</button>`))
  await page.waitForLoadState()
  changeSessions(acting, (session, target) => beforeRegistering(session, () => (isFrame(target) ? Promise.resolve() : new Promise(() => {}))))
  await acting.act([click('#go'), click('#go')])
  assert.match(await page.title(), /clickedclicked$/)
  assert.equal(log().match(/did not take the guard for new pages/g)?.length, 1)
})
