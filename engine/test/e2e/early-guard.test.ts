import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import type { CDPSession, Frame } from 'patchright'
import { EarlyGuard } from '../../src/early-guard.ts'
import type { Limits } from '../../src/limits.ts'
import { TOOLS_KEY } from '../../src/page-tools.ts'
import type { Acting } from '../helpers/acting.ts'
import { startActing } from '../helpers/acting.ts'
import { captureLog } from '../helpers/log.ts'
import { playServices, SERVICES } from '../helpers/services.ts'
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

/** Clicks, waits for the question about the form at this address, checks that nothing went out and says no. */
async function isHeld(acting: Acting, selector: string, target: string): Promise<void> {
  const [asked, posts] = [acting.questions.length, acting.site.posts.length]
  const denied = acting.fails(403, 'approval_denied', [click(selector)])
  const question = await acting.question(asked)
  await sleep(100)
  assert.deepEqual([question.summary.target, acting.site.posts.length], [target, posts])
  await acting.answer(question, false)
  await denied
  await sleep(100)
  assert.deepEqual([acting.questions.length, acting.site.posts.length], [asked + 1, posts])
}

/** Changes every session that is opened from here on. The engine and the test have the same browser context. */
function changeSessions(acting: Acting, change: (session: CDPSession) => void): void {
  const context = acting.engine.context(acting.profileId)
  const open = context.newCDPSession.bind(context)
  context.newCDPSession = async (target) => {
    const session = await open(target)
    change(session)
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

test('pages that follow each other quickly in one call and each send a form are all held', async (t) => {
  const acting = await start(t)
  for (const [what, url, more] of [['in the tab', null, ''], ['in the tab from site to site', null, '&sites'], ['in a frame of another site', otherSite(acting), '']] as const) {
    await t.test(what, async () => {
      const [asked, posts, visits] = [acting.questions.length, acting.site.posts.length, acting.site.asked.length]
      const chain = `${url ?? ''}/submit/first/chain?n=1${more}`
      // Late enough for the wait to have begun, because the end of the click asks about what is held by then.
      const go = (where: string): string => given(`<button id="go">Go</button>${url ? `<iframe src="${url}/"></iframe>` : ''}<script>document.getElementById('go').onclick = () => setTimeout(() => { ${where} = '${chain}' }, 1500)</script>`)
      await acting.open(go(url ? 'frames[0].location' : 'location'))
      const chained = (): number => acting.site.asked.slice(visits).filter((path) => path === '/submit/first/chain').length
      const denied = acting.fails(403, 'approval_denied', [click('#go'), url ? { type: 'wait', ms: 6_000 } : { type: 'wait', selector: '#end' }], { timeoutMs: 30_000 })
      const question = await acting.question(asked)
      assert.deepEqual([chained(), acting.site.posts.length], [CHAIN_END, posts])
      await acting.answer(question, false)
      await denied
      await sleep(100)
      assert.equal(acting.site.posts.length, posts)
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

test('new pages are held also while one guard takes over from another', async (t) => {
  const acting = await start(t)
  const page = await acting.open('/')
  const early = new EarlyGuard({ page, leaseMs: 60_000, warn: () => assert.fail('the browser took too long') })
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

test('no form is held in a page that comes while the user has the tab for a challenge', async (t) => {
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
    await sleep(100)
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
  assert.equal(await childOf(page).evaluate(`Symbol.for('${TOOLS_KEY}') in globalThis`), false)
  await acting.act([click('#send'), { type: 'wait', ms: 500 }])
  assert.deepEqual([posts, acting.questions], [['/recaptcha/sent'], []])
})

test('a form that a blank frame of a service sends in its first moment goes out', async (t) => {
  const acting = await start(t)
  const form = `<form method="post" action="https://www.google.com/recaptcha/inner"></form>`
  const kinds = {
    blank: `const frame = document.createElement('iframe'); document.body.append(frame); const inside = frame.contentDocument; inside.body.innerHTML = '${form}'; inside.forms[0].requestSubmit()`,
    'blank and loaded': `addEventListener('load', () => { const inside = frames[0].document; inside.body.innerHTML = '${form}'; inside.forms[0].requestSubmit() }); document.body.append(document.createElement('iframe'))`,
    srcdoc: `const frame = document.createElement('iframe'); frame.srcdoc = '${form}<script>document.forms[0].requestSubmit()<\\/script>'; document.body.append(frame)`,
  }
  const posts = await playServices(acting, `<body><script>const kinds = ${JSON.stringify(kinds).replaceAll('</', '<\\/')}; const kind = new URLSearchParams(location.search).get('kind'); if (kind) (0, eval)(kinds[kind])</script>`)
  for (const kind of Object.keys(kinds)) {
    await t.test(kind, async () => {
      posts.length = 0
      const page = await acting.open(
        given(`<iframe src="${SERVICES.reCAPTCHA}"></iframe><button id="go">Go</button><script>document.getElementById('go').onclick = () => { document.querySelector('iframe').src = '${SERVICES.reCAPTCHA}&kind=${kind}' }</script>`),
      )
      await childOf(page).waitForLoadState()
      await acting.act([click('#go'), { type: 'wait', ms: 1_000 }])
      assert.deepEqual([posts, acting.questions], [['/recaptcha/inner'], []])
    })
  }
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
  assert.equal(await inner().evaluate(`Symbol.for('${TOOLS_KEY}') in globalThis`), true)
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
