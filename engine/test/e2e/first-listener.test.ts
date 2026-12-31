import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import type { CDPSession, Frame } from 'patchright'
import { FIRST_SCRIPT } from '../../src/first-listener.ts'
import { FIRST_KEY } from '../../src/page-tools.ts'
import type { Acting } from '../helpers/acting.ts'
import { startActing } from '../helpers/acting.ts'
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

interface Registrations {
  /** All sessions that were opened, for whatever. */
  opened: number
  /** The sessions that have the listener for new documents. */
  sessions: CDPSession[]
  removed: number
}

/** Watches what the engine asks the browser for from here on. `before` runs before each registration of the listener. */
function watchRegistrations(acting: Acting, before: () => Promise<void> = () => Promise.resolve()): Registrations {
  const context = acting.engine.context(acting.profileId)
  const open = context.newCDPSession.bind(context)
  const seen: Registrations = { opened: 0, sessions: [], removed: 0 }
  context.newCDPSession = async (target) => {
    seen.opened++
    const session = await open(target)
    const send = session.send.bind(session) as (method: string, params?: { source?: string }) => Promise<unknown>
    const changed = async (method: string, params?: { source?: string }): Promise<unknown> => {
      const isListener = params?.source === FIRST_SCRIPT
      if (isListener) await before()
      const answer = await send(method, params)
      if (isListener) seen.sessions.push(session)
      if (method === 'Page.removeScriptToEvaluateOnNewDocument' && seen.sessions.includes(session)) seen.removed++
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
  const look = `document.body.dataset.found = JSON.stringify([Symbol.for('${FIRST_KEY}') in globalThis, Object.getOwnPropertySymbols(globalThis).map(String).filter((name) => name.includes('tabganger'))])`
  const page = await acting.open(given(`${FORM}<button id="go" type="button" onclick="look()">Go</button><script>const look = () => { ${look} }; look()</script>`))
  const found = (): Promise<unknown> => page.evaluate('document.body.dataset.found')
  assert.equal(await placeOf(page.mainFrame()), 'in front')
  assert.equal(await found(), '[false,[]]')
  await page.evaluate('delete document.body.dataset.found')
  await acting.act([click('#go')])
  assert.equal(await found(), '[false,[]]')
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
