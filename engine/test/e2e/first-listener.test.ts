import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import type { CDPSession, Frame } from 'patchright'
import { FIRST_SCRIPT } from '../../src/first-listener.ts'
import { FIRST_KEY } from '../../src/page-tools.ts'
import { within } from '../../src/time.ts'
import type { Acting } from '../helpers/acting.ts'
import { startActing } from '../helpers/acting.ts'
import { onCleanup } from '../helpers/cleanup.ts'
import { captureLog } from '../helpers/log.ts'
import { playServices, SERVICES } from '../helpers/services.ts'
import type { Page } from '../helpers/user.ts'
import { waitFor } from '../helpers/wait.ts'
import { given } from '../site/server.ts'

const click = (selector: string): object => ({ type: 'click', selector })
const start = (t: TestContext): Promise<Acting> => startActing(t, { submitMs: 500 })
const asks = (acting: Acting, askBeforeSubmit: boolean): Promise<unknown> => acting.engine.ok({ type: 'profiles.update', profileId: acting.profileId, askBeforeSubmit })
const navigate = async (acting: Acting, path: string): Promise<void> => {
  const { status, body } = await acting.agent.call('POST', `/tabs/${acting.tabId}/navigate`, { body: { url: acting.site.url + path } })
  assert.equal(status, 200, JSON.stringify(body))
}

const FORM = `<form id="f" method="post" action="/posted" target="in"><input name="t" value="1"><button id="s">Save</button></form><iframe name="in"></iframe>`
/** The first script of the page keeps the reading of a form from every listener after its own. */
const hiding = (html = ''): string => given(`<script>addEventListener('formdata', (event) => event.stopImmediatePropagation(), true)</script>${FORM}${html}`)

/** What the listener of the engine in this document is: missing, behind the one of the page or in front of it. */
const placeOf = (frame: Frame): Promise<string> =>
  frame.evaluate<string>(`(() => {
    const first = globalThis[Symbol.for('${FIRST_KEY}')]
    if (!first) return 'missing'
    let place = 'behind'
    const { look } = first
    first.look = () => { place = 'in front' }
    new FormData(document.getElementById('f'))
    first.look = look
    return place
  })()`)

/** Lets every page of the profile open tabs without a click, as a user can. The browser must be closed. */
function allowPopups({ dataDir, profileId }: Acting): void {
  const file = join(dataDir, 'profiles', profileId, 'Default', 'Preferences')
  const preferences = JSON.parse(readFileSync(file, 'utf8')) as { profile?: { default_content_setting_values?: object } }
  const { profile } = preferences
  preferences.profile = { ...profile, default_content_setting_values: { ...profile?.default_content_setting_values, popups: 1 } }
  writeFileSync(file, JSON.stringify(preferences))
}

interface Registrations {
  /** All sessions that were opened, for whatever. */
  opened: number
  /** Those of them that have not ended. */
  open: Set<CDPSession>
  /** The sessions that have the listener for new documents. */
  sessions: CDPSession[]
  removed: number
}

const REGISTER = 'Page.addScriptToEvaluateOnNewDocument'
const NEVER = new Promise<void>(() => {})

/**
 * Watches what the engine asks the browser for from here on. `before` runs before each registration of the listener.
 * `after` runs when the browser has carried out a command, before the engine gets the answer.
 */
function watchRegistrations(acting: Acting, before: () => Promise<void> = () => Promise.resolve(), after: (method: string) => Promise<void> = () => Promise.resolve()): Registrations {
  const context = acting.engine.context(acting.profileId)
  const open = context.newCDPSession.bind(context)
  const seen: Registrations = { opened: 0, open: new Set(), sessions: [], removed: 0 }
  context.newCDPSession = async (target) => {
    seen.opened++
    const session = await open(target)
    seen.open.add(session)
    session.on('close', () => seen.open.delete(session))
    const send = session.send.bind(session) as (method: string, params?: { source?: string }) => Promise<unknown>
    const changed = async (method: string, params?: { source?: string }): Promise<unknown> => {
      const isListener = params?.source === FIRST_SCRIPT
      if (isListener) await before()
      const answer = await send(method, params)
      if (isListener) seen.sessions.push(session)
      if (method === 'Page.removeScriptToEvaluateOnNewDocument' && seen.sessions.includes(session)) seen.removed++
      await after(method)
      return answer
    }
    session.send = changed as CDPSession['send']
    return session
  }
  return seen
}

for (const headless of [false, true]) {
  test(`the listener of the engine is in front of those of every page of a tab, ${headless ? 'without' : 'with'} a window`, async (t) => {
    const acting = await start(t)
    await acting.engine.ok({ type: 'profiles.update', profileId: acting.profileId, headless })
    const page = await acting.open(hiding())
    const main = page.mainFrame()
    assert.equal(await placeOf(main), 'in front')
    await navigate(acting, hiding('<p id="second"></p>'))
    assert.equal(await placeOf(main), 'in front')
    await page.goBack()
    assert.equal(await placeOf(main), 'in front')
    await page.reload()
    assert.equal(await placeOf(main), 'in front')
    await navigate(acting, given(`<iframe src="${hiding().replaceAll('"', '&quot;')}"></iframe>`))
    const inside = page.frames().find((frame) => frame.parentFrame() === main)
    assert.ok(inside)
    await inside.waitForLoadState()
    assert.equal(await placeOf(inside), 'in front')
  })
}

test('the first page of a tab comes only when the browser has the listener for it, which goes with the tab', async (t) => {
  const acting = await start(t)
  await acting.open('/')
  const path = hiding()
  let wasAsked: boolean | null = null
  const seen = watchRegistrations(acting, async () => {
    await sleep(500)
    wasAsked = acting.site.asked.includes('/given')
  })
  const page = await acting.open(path)
  assert.deepEqual([wasAsked, seen.sessions.length, await placeOf(page.mainFrame())], [false, 1, 'in front'])
  const { opened } = seen
  assert.equal((await acting.agent.call('DELETE', `/tabs/${acting.tabId}`)).status, 204)
  await sleep(500)
  assert.deepEqual([seen.opened, seen.sessions.length], [opened, 1])
  await assert.rejects((seen.sessions[0] as CDPSession).send('Page.enable'))
})

test('a profile that does not ask gets no listener and no session for it', async (t) => {
  const acting = await start(t)
  await acting.open('/')
  const seen = watchRegistrations(acting)
  await acting.open(hiding())
  const { opened } = seen
  assert.equal(seen.sessions.length, 1)
  await asks(acting, false)
  const page = await acting.open(hiding())
  assert.equal(await placeOf(page.mainFrame()), 'missing')
  await navigate(acting, hiding())
  assert.equal(await placeOf(page.mainFrame()), 'missing')
  assert.deepEqual([seen.sessions.length, seen.opened], [1, opened + opened - 1])
})

test('the next page of an open tab follows the setting of the profile', async (t) => {
  const acting = await start(t)
  await acting.open('/')
  await asks(acting, false)
  const page = await acting.open(hiding())
  const main = page.mainFrame()
  const seen = watchRegistrations(acting)
  await asks(acting, true)
  // The other tab has it too.
  await waitFor('the listener', () => seen.sessions.length === 2)
  assert.equal(await placeOf(main), 'missing')
  await navigate(acting, hiding())
  assert.equal(await placeOf(main), 'in front')
  // The same answer once more registers nothing.
  await asks(acting, true)
  await asks(acting, false)
  await waitFor('the end of the listener', () => seen.removed === 2)
  assert.deepEqual([seen.sessions.length, await placeOf(main)], [2, 'in front'])
  await navigate(acting, hiding())
  assert.equal(await placeOf(main), 'missing')
})

test('the setting is turned on when the browser has the listener for every open tab', async (t) => {
  const acting = await start(t)
  await asks(acting, false)
  await acting.open('/')
  const page = await acting.open(hiding())
  let n = 0
  // The tab that goes on below is the last one to get it.
  const seen = watchRegistrations(acting, () => sleep(150 * ++n))
  await asks(acting, true)
  assert.equal(seen.sessions.length, 2)
  await navigate(acting, hiding())
  assert.equal(await placeOf(page.mainFrame()), 'in front')
})

test('the answer to a change that was turned off and on again comes after the listener that the tab has then', async (t) => {
  const acting = await start(t)
  await asks(acting, false)
  const page = await acting.open('/')
  const [asked, arrival] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
  await page.route(/\/slow/, async (route) => {
    asked.resolve()
    await arrival.promise
    await route.continue()
  })
  // The page can't answer the browser before its own request is answered.
  await page.evaluate(`setTimeout(() => { const request = new XMLHttpRequest(); request.open('GET', '/slow?ms=0', false); request.send() }, 0), 1`)
  await asked.promise
  const going = asks(acting, true).then(async (answer) => {
    await navigate(acting, hiding())
    return answer
  })
  await sleep(50)
  const others = [asks(acting, false), asks(acting, true)]
  // An answer that does not wait for the listener is here by then, and the tab is on its way without it.
  await sleep(300)
  arrival.resolve()
  const { profile } = (await going) as { profile: { askBeforeSubmit: boolean } }
  assert.deepEqual([profile.askBeforeSubmit, await placeOf(page.mainFrame())], [true, 'in front'])
  await Promise.all(others)
})

test('the setting is turned on while a page opens one busy tab after the other, and a form is asked about right after that', async (t) => {
  const acting = await start(t)
  // The first start of the browser writes the file.
  await acting.open('/')
  await acting.engine.ok({ type: 'profile.close', profileId: acting.profileId })
  allowPopups(acting)
  await asks(acting, false)
  await acting.open(given(FORM))
  const { tabId } = acting
  // Another host, so that the busy tabs do not hold the page that opens them.
  const busy = acting.site.url.replace('127.0.0.1', 'localhost') + given(`<script>const request = new XMLHttpRequest(); request.open('GET', '/slow?ms=1500', false); request.send(); close()</script>`)
  await acting.open(given(`<script>setInterval(() => open(${JSON.stringify(busy).replaceAll('</', '<\\/')}, '_blank', 'noopener'), 1000)</script>`))
  acting.tabId = tabId
  const opened = (): number => acting.site.asked.filter((path) => path.startsWith('/slow')).length
  await waitFor('two busy tabs', () => opened() >= 2)
  assert.ok(await within(asks(acting, true), 5_000), 'the command is not answered')
  assert.equal(acting.engine.profile(acting.profileId)?.askBeforeSubmit, true)
  const before = opened()
  const calling = acting.act([click('#s')])
  await acting.answer(await acting.question(), true)
  await calling
  await waitFor('the post', () => acting.site.posts.length === 1)
  // The page has not stopped by then.
  await waitFor('the next busy tab', () => opened() > before)
})

test('the answer to a change comes after the listener of a tab that a busy page had opened before it', async (t) => {
  const acting = await start(t)
  // The first start of the browser writes the file.
  await acting.open('/')
  await acting.engine.ok({ type: 'profile.close', profileId: acting.profileId })
  allowPopups(acting)
  await asks(acting, false)
  const opener = await acting.open('/')
  const arrived = Promise.withResolvers<Page>()
  let hasCome = false
  acting.engine.context(acting.profileId).on('page', (page) => {
    hasCome = true
    arrived.resolve(page)
  })
  let n = 0
  // The new tab comes a moment before the page has its listener. It gets its own late enough for an answer that does not wait for it.
  watchRegistrations(acting, () => (++n === 2 ? sleep(100) : Promise.resolve()))
  // The new tab shares the process of the page, so the browser tells of it only when the page answers again.
  await opener.evaluate(`setTimeout(() => { open('/', '_blank'); const request = new XMLHttpRequest(); request.open('GET', '/slow?ms=1000', false); request.send() }, 0), 1`)
  await waitFor('the busy page', () => acting.site.asked.some((path) => path.startsWith('/slow')))
  await sleep(200)
  assert.equal(hasCome, false)
  await asks(acting, true)
  const popup = await arrived.promise
  await popup.goto(acting.site.url + hiding())
  assert.equal(await placeOf(popup.mainFrame()), 'in front')
})

test('a change that comes again after a page opened a busy tab is answered after the listener of that tab', async (t) => {
  const acting = await start(t)
  // The first start of the browser writes the file.
  await acting.open('/')
  await acting.engine.ok({ type: 'profile.close', profileId: acting.profileId })
  allowPopups(acting)
  await asks(acting, false)
  const opener = await acting.open('/')
  const arrived = acting.engine.context(acting.profileId).waitForEvent('page')
  const seen = watchRegistrations(acting)
  await asks(acting, true)
  const { opened } = seen
  await sleep(1_500)
  // Another host, so that the new tab has a process of its own and the engine learns of it while it is busy.
  const busy = acting.site.url.replace('127.0.0.1', 'localhost') + given(`<script>const request = new XMLHttpRequest(); request.open('GET', '/slow?ms=700', false); request.send()</script>`)
  await opener.evaluate(`setTimeout(() => open(${JSON.stringify(busy).replaceAll('</', '<\\/')}, '_blank', 'noopener'), 0), 1`)
  const popup = await arrived
  await waitFor('the new tab in the engine', () => seen.opened > opened)
  await sleep(100)
  await asks(acting, true)
  await popup.goto(acting.site.url + hiding())
  assert.equal(await placeOf(popup.mainFrame()), 'in front')
})

test('the setting is turned on with one warning when the browser does not answer about the listener', async (t) => {
  const log = captureLog(t)
  const acting = await start(t)
  await asks(acting, false)
  const page = await acting.open(hiding())
  watchRegistrations(acting, () => NEVER)
  const before = log().length
  assert.ok(await within(asks(acting, true), 20_000), 'the command is not answered')
  assert.equal(acting.engine.profile(acting.profileId)?.askBeforeSubmit, true)
  const lines = log().slice(before).split('\n').filter((line) => line.includes('did not take the listener for forms'))
  assert.equal(lines.length, 1)
  assert.ok(!lines[0]?.includes('127.0.0.1'), lines[0])
  await navigate(acting, hiding())
  assert.equal(await placeOf(page.mainFrame()), 'missing')
})

test('the first page of a tab waits for the listener that the tab has after the setting went off and on', async (t) => {
  const acting = await start(t)
  await acting.open('/')
  // The browser goes on without a tab of the agent, so all registrations below are for the new one.
  assert.equal((await acting.agent.call('DELETE', `/tabs/${acting.tabId}`)).status, 204)
  const holds = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
  let begun = 0
  watchRegistrations(acting, async () => {
    await holds[begun++]?.promise
  })
  const opening = acting.open(hiding())
  await waitFor('the first registration', () => begun === 1)
  await asks(acting, false)
  const turnedOn = asks(acting, true)
  await waitFor('the registration after the change', () => begun === 2)
  holds[0]?.resolve()
  await sleep(300)
  assert.ok(!acting.site.asked.includes('/given'), 'the page came before the listener')
  holds[1]?.resolve()
  const page = await opening
  await turnedOn
  assert.equal(await placeOf(page.mainFrame()), 'in front')
})

test('nothing of the listener stays in the browser when the setting is turned off before the browser has answered', async (t) => {
  for (const [what, held] of [['about the script', REGISTER], ['about the events of the page', 'Page.enable']] as const) {
    await t.test(what, async (t) => {
      const acting = await start(t)
      await asks(acting, false)
      const page = await acting.open(hiding())
      const seen = watchRegistrations(acting, undefined, (method) => (method === held ? NEVER : Promise.resolve()))
      const turnedOn = asks(acting, true)
      await waitFor('the script in the browser', () => seen.sessions.length === 1)
      assert.equal(seen.open.size, 1)
      await asks(acting, false)
      await waitFor('the end of the session', () => seen.open.size === 0)
      await navigate(acting, hiding())
      assert.equal(await placeOf(page.mainFrame()), 'missing')
      await turnedOn
      assert.deepEqual([seen.opened, seen.open.size], [1, 0])
    })
  }
})

test('a page that is on its way when the setting is turned off has no listener, also when the browser answers about it only then', async (t) => {
  const acting = await start(t)
  await asks(acting, false)
  const page = await acting.open('/')
  const [answer, arrival] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
  const seen = watchRegistrations(acting, undefined, (method) => (method === REGISTER ? answer.promise : Promise.resolve()))
  await page.route(/\/given/, async (route) => {
    await arrival.promise
    await route.continue()
  })
  const turnedOn = asks(acting, true)
  await waitFor('the script in the browser', () => seen.sessions.length === 1)
  const going = page.goto(acting.site.url + hiding())
  await page.waitForRequest(/\/given/)
  await asks(acting, false)
  answer.resolve()
  // The browser ends nothing before the page is there. The engine has asked for it by then.
  await sleep(100)
  arrival.resolve()
  await going
  assert.equal(await placeOf(page.mainFrame()), 'missing')
  await turnedOn
  await waitFor('the end of the session', () => seen.open.size === 0)
})

test('each open tab has one session for the listener or none after quick changes of the setting', async (t) => {
  const thrown: unknown[] = []
  const note = (error: unknown): void => void thrown.push(error)
  for (const event of ['uncaughtException', 'unhandledRejection']) {
    process.on(event, note)
    onCleanup(t, () => void process.off(event, note))
  }
  const acting = await start(t)
  await asks(acting, false)
  await acting.open('/')
  const page = await acting.open('/')
  const seen = watchRegistrations(acting)
  for (const pauseMs of [0, 3]) {
    for (const last of [true, false]) {
      await t.test(`${last ? 'on' : 'off'} at the end, ${pauseMs} ms apart`, async () => {
        const changes: Array<Promise<unknown>> = []
        for (let n = 9; n >= 0; n--) {
          changes.push(asks(acting, n % 2 === 0 ? last : !last))
          if (pauseMs > 0) await sleep(pauseMs)
        }
        await changes.at(-1)
        const expected = last ? 2 : 0
        await waitFor('the end of the other sessions', () => seen.open.size === expected)
        await Promise.all(changes)
        await sleep(300)
        assert.equal(seen.open.size, expected)
        await navigate(acting, hiding())
        assert.equal(await placeOf(page.mainFrame()), last ? 'in front' : 'missing')
      })
    }
  }
  assert.deepEqual(thrown, [])
})

test('a tab that the engine gave up without the browser closing it has no listener in its next page', async (t) => {
  const acting = await start(t)
  await acting.open('/')
  const seen = watchRegistrations(acting)
  const page = await acting.open(hiding())
  page.close = () => Promise.reject(new Error('The tab stays'))
  await acting.agent.fails(500, 'internal', 'DELETE', `/tabs/${acting.tabId}`)
  await waitFor('the end of the listener', () => seen.removed === 1)
  await page.reload()
  assert.equal(await placeOf(page.mainFrame()), 'missing')
})

test('a tab that a page opened has the listener from its next page on', async (t) => {
  const acting = await start(t)
  const page = await acting.open(given(`<a id="go" target="_blank" href="${hiding().replaceAll('"', '&quot;')}">Go</a>`))
  const seen = watchRegistrations(acting)
  const [popup] = await Promise.all([page.waitForEvent('popup'), page.click('#go')])
  await waitFor('the listener', () => seen.sessions.length === 1)
  await popup.waitForLoadState()
  await popup.reload()
  assert.equal(await placeOf(popup.mainFrame()), 'in front')
})

test('the listener is registered again when its session ends by itself', async (t) => {
  const acting = await start(t)
  await acting.open('/')
  const seen = watchRegistrations(acting)
  const page = await acting.open(hiding())
  const [session] = seen.sessions
  assert.ok(session)
  await session.detach()
  await waitFor('the next registration', () => seen.sessions.length === 2)
  await navigate(acting, hiding())
  assert.equal(await placeOf(page.mainFrame()), 'in front')
})

test('a tab works and there is one warning when the browser does not take the listener', async (t) => {
  const log = captureLog(t)
  const acting = await start(t)
  await acting.open('/')
  let answer = (): Promise<void> => Promise.reject(new Error('Protocol error (Page.addScriptToEvaluateOnNewDocument): Not allowed'))
  watchRegistrations(acting, () => answer())
  for (const [what, next] of [['it refuses', answer], ['it does not answer', () => new Promise<void>(() => {})]] as const) {
    await t.test(what, async () => {
      answer = next
      const before = log().length
      const page = await acting.open(hiding())
      assert.equal(await placeOf(page.mainFrame()), 'missing')
      const [asked, posts] = [acting.questions.length, acting.site.posts.length]
      const calling = acting.act([click('#s')])
      await acting.answer(await acting.question(asked), true)
      await calling
      await waitFor('the post', () => acting.site.posts.length === posts + 1)
      const lines = log().slice(before).split('\n').filter((line) => line.includes('did not take the listener for forms'))
      assert.equal(lines.length, 1)
      assert.ok(!lines[0]?.includes('127.0.0.1'), lines[0])
    })
  }
})

test('a frame of a service has no listener of the engine, also when it shares its process with the page', async (t) => {
  const acting = await start(t)
  await playServices(acting, FORM)
  await acting.engine.context(acting.profileId).route('https://www.google.com/around', (route) =>
    route.fulfill({ contentType: 'text/html', body: `<!doctype html><title>Around</title>${FORM}<iframe src="${SERVICES.reCAPTCHA}"></iframe><iframe src="/other"></iframe>` }),
  )
  acting.tabId = (await acting.agent.openTab(acting.profileId, 'https://www.google.com/around')).id
  const { page } = acting
  const frameAt = (part: string): Promise<Frame> => waitFor(part, () => page.frames().find((frame) => frame.url().includes(part)))
  const [service, other] = [await frameAt('/recaptcha/'), await frameAt('/other')]
  for (const frame of [service, other]) await frame.waitForLoadState()
  assert.deepEqual([await placeOf(page.mainFrame()), await placeOf(other), await placeOf(service)], ['in front', 'in front', 'missing'])
})

test('the scripts of a page do not find the listener of the engine', async (t) => {
  const acting = await start(t)
  // The windows of the page and of the frame in it, which the listener goes through too.
  const look = `document.body.dataset.found = JSON.stringify([globalThis, frames[0]].flatMap((view) => [Symbol.for('${FIRST_KEY}') in view, ['look', 'more', 'highest'].filter((name) => name in view), Object.getOwnPropertySymbols(view).map(String).filter((name) => name.includes('tabganger'))]))`
  const page = await acting.open(given(`${FORM}<button id="go" type="button" onclick="look()">Go</button><script>const look = () => { ${look} }; look()</script>`))
  const found = (): Promise<unknown> => page.evaluate('document.body.dataset.found')
  assert.equal(await placeOf(page.mainFrame()), 'in front')
  assert.equal(await found(), '[false,[],[],false,[],[]]')
  await page.evaluate('delete document.body.dataset.found')
  await acting.act([click('#go')])
  assert.equal(await found(), '[false,[],[],false,[],[]]')
})

test('the reading of a form in a frame inside of a page of another site makes no error', async (t) => {
  const acting = await start(t)
  const inner = given(`<script>addEventListener('error', (event) => { document.body.dataset.error = event.message })</script>${FORM}<button id="go" type="button" onclick="new FormData(document.getElementById('f')); document.body.dataset.read = 'yes'">Go</button>`)
  const page = await acting.open(given(`<iframe id="i"></iframe><script>document.getElementById('i').src = 'http://localhost:' + location.port + ${JSON.stringify(inner)}</script>`))
  const { elements } = await acting.content()
  const go = elements.find(({ name }) => name === 'Go')
  const frame = page.frames().find((one) => one.url().startsWith('http://localhost'))
  assert.ok(go && frame)
  // The console of the browser also gets the errors of the engine's own world, which the page does not hear of.
  const session = await page.context().newCDPSession(frame)
  const errors: string[] = []
  session.on('Runtime.exceptionThrown', ({ exceptionDetails }) => errors.push(exceptionDetails.exception?.description ?? exceptionDetails.text))
  await session.send('Runtime.enable')
  await acting.act([{ type: 'click', ref: go.ref }])
  // The call has put the listener there, so it has looked for the window above.
  assert.equal(await placeOf(frame), 'in front')
  assert.deepEqual([await frame.evaluate('[document.body.dataset.read, document.body.dataset.error]'), errors], [['yes', undefined], []])
})

/** Writes down whether a call looks at the time of each event about a form that comes. */
const WATCH = `{
  const first = globalThis[Symbol.for('${FIRST_KEY}')]
  globalThis.seenLooks = []
  for (const type of ['submit', 'formdata']) addEventListener(type, () => seenLooks.push([type, first?.look === null]), true)
}`

test('nothing of the engine looks at a form that the user sends between calls', async (t) => {
  const acting = await start(t)
  const cases: Array<[string, (page: Page) => Promise<unknown>]> = [
    ['in a page that no call has touched', () => Promise.resolve()],
    ['after a call that reads the page', () => acting.content()],
    ['right after a call that acts', () => acting.act([click('#x')])],
    ['a while after a call that acts', () => acting.act([click('#x')]).then(() => sleep(10_000))],
  ]
  for (const [what, before] of cases) {
    await t.test(what, async () => {
      const page = await acting.openNext(given(`${FORM}<button id="x" type="button">X</button>`))
      const posts = acting.site.posts.length
      await before(page)
      await page.evaluate(WATCH)
      await page.click('#s')
      await waitFor('the post', () => acting.site.posts.length === posts + 1)
      assert.deepEqual(await page.evaluate('seenLooks'), [['submit', true], ['formdata', true]])
      assert.deepEqual(acting.questions, [])
    })
  }
})
