import assert from 'node:assert/strict'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import type { EngineConfig } from '../../src/engine.ts'
import type { PageContent } from '../../src/content.ts'
import { DEADLINE, FIXED_DEADLINE } from '../../src/jobs.ts'
import type { TabView } from '../../src/tabs.ts'
import type { Site } from '../site/server.ts'
import { given, startSite } from '../site/server.ts'
import { Agent } from '../helpers/api.ts'
import { onPicture } from '../helpers/capture.ts'
import { onCleanup, setEnvironment, tempDir } from '../helpers/cleanup.ts'
import type { LiveEngine } from '../helpers/in-process.ts'
import { startLiveEngine } from '../helpers/in-process.ts'
import type { Page } from '../helpers/user.ts'
import { pickPort } from '../helpers/ports.ts'
import { waitFor } from '../helpers/wait.ts'

interface Setup {
  engine: LiveEngine
  agent: Agent
  site: Site
  dataDir: string
  profileId: string
  /** The tab in the browser that shows this path. */
  page: (path: string) => Page
  /** Waits until a tab shows this path. */
  shown: (path: string) => Promise<Page>
}

async function setup(t: TestContext, config: Partial<EngineConfig> = {}): Promise<Setup> {
  const site = await startSite()
  onCleanup(t, () => site.close())
  const dataDir = tempDir(t)
  const engine = await startLiveEngine(t, dataDir, config)
  const profileId = await engine.create('work')
  const find = (path: string) => engine.context(profileId).pages().find((one) => one.url() === site.url + path)
  const page = (path: string): Page => {
    const found = find(path)
    assert.ok(found, `no tab shows ${path}`)
    return found
  }
  const shown = (path: string): Promise<Page> => waitFor(`a tab with ${path}`, () => find(path))
  return { engine, agent: new Agent(engine.state.api.port), site, dataDir, profileId, page, shown }
}

/** The user quits a browser that closes its tabs first and reports its end this much later. */
async function quitLate({ engine, profileId }: Setup, lateMs: number): Promise<void> {
  const context = engine.context(profileId)
  const browser = await context.browser()?.newBrowserCDPSession()
  assert.ok(browser)
  const { targetInfos } = await browser.send('Target.getTargets')
  const tabs = targetInfos.filter(({ type }) => type === 'page')
  await Promise.all(tabs.map(({ targetId }) => browser.send('Target.closeTarget', { targetId })))
  await waitFor('the tabs to close', () => context.pages().length === 0)
  await sleep(lateMs)
  // The answer can be lost with the browser.
  await browser.send('Browser.close').catch(() => {})
}

const ids = (tabs: TabView[]): string[] => tabs.map(({ id }) => id)

test('an agent opens a tab, moves it and closes it', async (t) => {
  const { engine, agent, site, profileId } = await setup(t)
  const tab = await agent.openTab('work', `${site.url}/`)
  assert.match(tab.id, /^t_[a-z2-7]{12}$/)
  assert.deepEqual(tab, { id: tab.id, profileId, url: `${site.url}/`, title: 'Home', status: 200 })
  assert.equal(engine.profile(profileId)?.status, 'running')
  // Beside the tab the browser starts with, which is the user's.
  assert.equal(engine.context(profileId).pages().length, 2)

  const moved = await agent.navigate(tab.id, `${site.url}/nothing`)
  assert.deepEqual(moved, { ...tab, url: `${site.url}/nothing`, title: 'Not found', status: 404 })
  assert.deepEqual(await agent.navigate(tab.id, `${site.url}/nothing#part`), { ...moved, url: `${site.url}/nothing#part` })
  assert.equal((await agent.tabs('work'))[0]?.status, 404)

  assert.equal((await agent.call('DELETE', `/tabs/${tab.id}`)).status, 204)
  assert.equal(engine.context(profileId).pages().length, 1)
  assert.deepEqual(await agent.tabs('work'), [])
  await agent.fails(404, 'tab_not_found', 'DELETE', `/tabs/${tab.id}`)
  await agent.fails(404, 'tab_not_found', 'POST', `/tabs/${tab.id}/navigate`, { body: { url: site.url } })
})

test('tabs of the user are not visible and a status follows the user', async (t) => {
  const { engine, agent, site, profileId, page } = await setup(t)
  await engine.ok({ type: 'profile.open', profileId })
  assert.deepEqual(await agent.tabs('work'), [])
  const { id } = await agent.openTab('work', `${site.url}/`)
  await page('/').goto(`${site.url}/nothing`)
  assert.deepEqual(await agent.tabs('work'), [
    { id, profileId, url: `${site.url}/nothing`, title: 'Not found', status: 404 },
  ])
  const status = (await agent.call('GET', '/status')).body as { tabs: number }
  assert.equal(status.tabs, 1)
})

test('a page behind a login gives login_required and works on the same tab after the login', async (t) => {
  const { agent, site, page } = await setup(t)
  const body = { url: `${site.url}/account` }
  const { tabId } = await agent.fails(409, 'login_required', 'POST', '/profiles/work/tabs', { body })
  assert.ok(tabId)
  assert.deepEqual(ids(await agent.tabs('work')), [tabId])
  assert.equal((await agent.fails(409, 'login_required', 'POST', `/tabs/${tabId}/navigate`, { body })).tabId, tabId)

  const asItIs = await agent.navigate(tabId, body.url, { allowLogin: true })
  assert.deepEqual([asItIs.url, asItIs.title, asItIs.status], [`${site.url}/login`, 'Log in', 200])
  // Going to the login page on purpose is no error.
  assert.equal((await agent.navigate(tabId, `${site.url}/login`)).title, 'Log in')

  const login = page('/login')
  await login.fill('[name=username]', 'a@example.com')
  await login.click('button')
  await login.waitForURL(`${site.url}/account`)
  assert.equal((await agent.navigate(tabId, body.url)).title, 'Account')
  assert.equal((await agent.openTab('work', body.url)).title, 'Account')
})

test('a page that does not load is reported by the name of the error and not by its URL', async (t) => {
  const { engine, agent, site, profileId } = await setup(t)
  // Nothing listens there.
  const url = `http://127.0.0.1:${pickPort()}/?key=secret-marker&x=net::ERR_SECRET`
  const opened = await agent.fails(502, 'navigation_failed', 'POST', '/profiles/work/tabs', { body: { url } })
  assert.match(opened.message, /net::ERR_CONNECTION_REFUSED/)
  assert.ok(!opened.message.includes('secret') && !opened.message.includes('SECRET'))
  assert.equal(opened.tabId, undefined)
  assert.deepEqual(await agent.tabs('work'), [])
  assert.equal(engine.context(profileId).pages().length, 1)

  const { id } = await agent.openTab('work', `${site.url}/`)
  assert.equal((await agent.fails(502, 'navigation_failed', 'POST', `/tabs/${id}/navigate`, { body: { url } })).tabId, id)
  assert.equal((await agent.tabs('work'))[0]?.status, null)
  // The next call starts the moment the failed one ends. The error page of the browser, which comes
  // a little later, must not cut it off.
  for (let n = 0; n < 5; n++) {
    const [, home] = await Promise.all([
      agent.fails(502, 'navigation_failed', 'POST', `/tabs/${id}/navigate`, { body: { url } }),
      sleep(1).then(() => agent.navigate(id, `${site.url}/`)),
    ])
    assert.equal(home.title, 'Home')
  }
})

test('a page whose script loops gives 504, loses its tab and holds up nothing else', async (t) => {
  const { engine, agent, site, profileId } = await setup(t)
  const { id: other } = await agent.openTab('work', `${site.url}/`)
  const { id } = await agent.openTab('work', `${site.url}/`)
  const url = `${site.url}/loop`
  const stuck = agent.fails(504, 'timeout', 'POST', `/tabs/${id}/navigate`, { body: { url, timeoutMs: 1_500 } })
  await sleep(500)
  const started = Date.now()
  assert.equal((await agent.call('DELETE', `/tabs/${other}`)).status, 204)
  assert.ok(Date.now() - started < 1_000)
  assert.equal((await stuck).tabId, undefined)
  await agent.fails(404, 'tab_not_found', 'DELETE', `/tabs/${id}`)

  const body = { url, timeoutMs: 1_000 }
  await agent.fails(504, 'timeout', 'POST', '/profiles/work/tabs', { body })
  assert.deepEqual(await agent.tabs('work'), [])
  assert.equal(engine.context(profileId).pages().length, 1)
})

test('a call that runs out of time is told to send a larger timeoutMs only when it takes one', async (t) => {
  const { agent, site, page, shown } = await setup(t, { limits: { actionMs: 1_000 } })
  const { id } = await agent.openTab('work', `${site.url}/`)
  const hanging = agent.fails(404, 'tab_not_found', 'POST', `/tabs/${id}/navigate`, { body: { url: `${site.url}/never` } })
  await shown('/never')
  // Those on the tab wait for the navigation until their time is up.
  const url = `${site.url}/never`
  for (const [method, path, fields, message] of [
    ['GET', `/tabs/${id}/content`, null, FIXED_DEADLINE],
    ['POST', `/tabs/${id}/actions`, { actions: [{ type: 'wait', ms: 1 }] }, DEADLINE],
    ['POST', `/tabs/${id}/form`, { fields: [{ selector: '#name', value: 'a' }] }, DEADLINE],
    ['POST', `/tabs/${id}/navigate`, { url }, DEADLINE],
    ['POST', `/tabs/${id}/capture`, { format: 'png' }, DEADLINE],
    ['POST', '/profiles/work/tabs', { url }, DEADLINE],
    ['POST', '/capture', { url, format: 'png', profile: 'work' }, DEADLINE],
  ] as const) {
    const failure = await agent.fails(504, 'timeout', method, path, fields === null ? {} : { body: { ...fields, timeoutMs: 100 } })
    assert.equal(failure.message, message, `${method} ${path}`)
  }
  assert.equal((await agent.call('DELETE', `/tabs/${id}`)).status, 204)
  await hanging

  // A read that is under way loses its tab.
  const looping = await agent.openTab('work', `${site.url}/`)
  await page('/').evaluate('void setTimeout(() => { for (;;); }, 0)')
  await sleep(200)
  const { message, tabId } = await agent.fails(504, 'timeout', 'GET', `/tabs/${looping.id}/content`)
  assert.deepEqual([message, tabId], [FIXED_DEADLINE, undefined])
})

test('a tab with a looping script is still listed and can be closed while a call hangs', async (t) => {
  const { agent, site, page, shown } = await setup(t)
  const { id } = await agent.openTab('work', `${site.url}/`)
  const hanging = agent.fails(404, 'tab_not_found', 'POST', `/tabs/${id}/navigate`, { body: { url: `${site.url}/never` } })
  await shown('/never')
  const waiting = agent.fails(404, 'tab_not_found', 'POST', `/tabs/${id}/navigate`, { body: { url: `${site.url}/` } })
  await sleep(100)
  const started = Date.now()
  assert.equal((await agent.call('DELETE', `/tabs/${id}`)).status, 204)
  await Promise.all([hanging, waiting])
  assert.ok(Date.now() - started < 2_000)

  const looping = await agent.openTab('work', `${site.url}/`)
  await page('/').evaluate('void setTimeout(() => { for (;;); }, 0)')
  await sleep(200)
  const asked = Date.now()
  assert.deepEqual(await agent.tabs('work'), [looping])
  assert.ok(Date.now() - asked < 2_500)
  assert.equal((await agent.call('DELETE', `/tabs/${looping.id}`)).status, 204)
})

test('tabs that hang together are closed together', async (t) => {
  const { engine, agent, site, profileId } = await setup(t)
  await agent.openTab('work', `${site.url}/`)
  const timeoutMs = 5_000
  const late = await Promise.all(
    Array.from({ length: 8 }, async () => {
      const started = Date.now()
      await agent.fails(504, 'timeout', 'POST', '/profiles/work/tabs', { body: { url: `${site.url}/loop`, timeoutMs } })
      return Date.now() - started - timeoutMs
    }),
  )
  assert.ok(Math.max(...late) < 5_000, late.join())
  assert.equal(engine.context(profileId).pages().length, 2)
})

test('a call that ends while the browser still starts leaves no tab behind', async (t) => {
  const { engine, agent, site, profileId } = await setup(t)
  const body = { url: `${site.url}/`, timeoutMs: 20 }
  assert.equal((await agent.fails(504, 'timeout', 'POST', '/profiles/work/tabs', { body })).tabId, undefined)
  await waitFor('the browser', () => engine.profile(profileId)?.status === 'running')
  assert.equal((await agent.openTab('work', body.url)).title, 'Home')
  await waitFor('the first tab to close', () => engine.context(profileId).pages().length === 2, 3_000)
  assert.equal((await agent.tabs('work')).length, 1)
})

test('a second call on a tab waits for the first', async (t) => {
  const { agent, site } = await setup(t)
  const { id } = await agent.openTab('work', `${site.url}/`)
  const order: string[] = []
  const first = agent.navigate(id, `${site.url}/slow?ms=600`).then((tab) => order.push(tab.title))
  await sleep(100)
  // It has less time than the first one still needs, so it never starts and the tab stays.
  const body = { url: `${site.url}/`, timeoutMs: 100 }
  const short = agent.fails(504, 'timeout', 'POST', `/tabs/${id}/navigate`, { body })
  const second = agent.navigate(id, `${site.url}/`).then((tab) => order.push(tab.title))
  assert.equal((await short).tabId, id)
  await Promise.all([first, second])
  assert.deepEqual(order, ['Slow', 'Home'])
})

test('a client that disconnects stops its job', async (t) => {
  const { agent, site, page, shown, profileId, engine } = await setup(t)
  const { id } = await agent.openTab('work', `${site.url}/`)
  const leave = async (path: string): Promise<void> => {
    const client = new AbortController()
    const calling = agent.call('POST', path, { body: { url: `${site.url}/never` }, signal: client.signal })
    await shown('/never')
    client.abort()
    await assert.rejects(calling, { name: 'AbortError' })
  }
  await leave(`/tabs/${id}/navigate`)
  await waitFor('the browser to stop loading', () => site.dropped.includes('/never'), 3_000)
  assert.ok(page('/never'))
  // The tab is free at once and not only after the 30 seconds of the first call.
  assert.equal((await agent.navigate(id, `${site.url}/`, { timeoutMs: 3_000 })).title, 'Home')

  // Nobody would know the id of a tab that was just being opened.
  await leave('/profiles/work/tabs')
  await waitFor('the tab to close', () => engine.context(profileId).pages().length === 2, 3_000)
  assert.deepEqual(ids(await agent.tabs('work')), [id])
})

test('a client that leaves a page whose script loops takes the tab with it', async (t) => {
  const { engine, agent, site, profileId } = await setup(t)
  const { id } = await agent.openTab('work', `${site.url}/`)
  const client = new AbortController()
  const calling = agent.call('POST', `/tabs/${id}/navigate`, { body: { url: `${site.url}/loop` }, signal: client.signal })
  await waitFor('the page', () => site.asked.includes('/loop'))
  await sleep(500)
  client.abort()
  await assert.rejects(calling, { name: 'AbortError' })
  await agent.fails(404, 'tab_not_found', 'POST', `/tabs/${id}/navigate`, { body: { url: `${site.url}/` } })
  await waitFor('the tab to close', () => engine.context(profileId).pages().length === 1, 3_000)
})

test('a crashed tab is closed and its calls end', async (t) => {
  const { engine, agent, site, profileId, page, shown } = await setup(t)
  const crash = async (tab: Page): Promise<void> => {
    const protocol = await engine.context(profileId).newCDPSession(tab)
    // It never answers.
    protocol.send('Page.crash').catch(() => {})
  }
  const body = { url: `${site.url}/` }
  const idle = await agent.openTab('work', `${site.url}/nothing`)
  await crash(page('/nothing'))
  await waitFor('the tab to go', async () => (await agent.tabs('work')).length === 0, 3_000)
  const { message } = await agent.fails(404, 'tab_not_found', 'POST', `/tabs/${idle.id}/navigate`, { body })
  assert.match(message, /Open a new tab/)

  const { id } = await agent.openTab('work', body.url)
  const running = agent.fails(404, 'tab_not_found', 'POST', `/tabs/${id}/navigate`, { body: { url: `${site.url}/never` } })
  const never = await shown('/never')
  const waiting = agent.fails(404, 'tab_not_found', 'POST', `/tabs/${id}/navigate`, { body })
  await crash(never)
  await Promise.all([running, waiting])
  await waitFor('the tabs to close', () => engine.context(profileId).pages().length === 1, 3_000)
})

test('a page that keeps going on to itself is never an internal error', async (t) => {
  const { agent, site } = await setup(t)
  const body = { url: `${site.url}/restless`, timeoutMs: 2_000 }
  const answers: number[] = []
  for (let n = 0; n < 8; n++) {
    const { id } = await agent.openTab('work', `${site.url}/`)
    const { status, body: answer } = await agent.call('POST', `/tabs/${id}/navigate`, { body })
    answers.push(status)
    // The page can cut off the load that was asked for, or never let one come to its end.
    if (status === 502) assert.equal((answer as { error: { tabId?: string } }).error.tabId, id)
    else assert.ok(status === 200 || status === 504, answers.join())
  }
})

test('a site that asks for a password in a dialog of the browser is named as that', async (t) => {
  const { agent, site } = await setup(t)
  const body = { url: `${site.url}/basic` }
  const { message } = await agent.fails(502, 'navigation_failed', 'POST', '/profiles/work/tabs', { body })
  assert.match(message, /user name and password in a dialog of the browser.*net::ERR_INVALID_AUTH_CREDENTIALS/)
  assert.ok(!message.includes('secret-marker'))
})

test('a profile holds 20 tabs, also when they are opened at once', async (t) => {
  const { agent, site } = await setup(t)
  const body = { url: `${site.url}/` }
  const answers = await Promise.all(
    Array.from({ length: 22 }, () => agent.call('POST', '/profiles/work/tabs', { body })),
  )
  assert.deepEqual(answers.map(({ status }) => status).sort(), [...Array<number>(20).fill(201), 429, 429])
  await agent.fails(429, 'too_many_tabs', 'POST', '/profiles/work/tabs', { body })
  const [first] = await agent.tabs('work')
  await agent.call('DELETE', `/tabs/${first?.id}`)
  await agent.openTab('work', body.url)
  assert.equal((await agent.tabs('work')).length, 20)
})

test('a tab that no call touches is closed and a call keeps it open', async (t) => {
  const { engine, agent, site, profileId } = await setup(t, { limits: { idleTabMs: 2_000 } })
  const { id } = await agent.openTab('work', `${site.url}/`)
  // Longer than the limit, but at work.
  assert.equal((await agent.navigate(id, `${site.url}/slow?ms=3000`)).title, 'Slow')
  await sleep(1_000)
  // Looking at the list does not count as using a tab.
  assert.deepEqual(ids(await agent.tabs('work')), [id])
  await waitFor('the end of the tab', async () => (await agent.tabs('work')).length === 0)
  // It is out of the list before the browser has closed it.
  await waitFor('the browser to close it', () => engine.context(profileId).pages().length === 1)
  await agent.fails(404, 'tab_not_found', 'DELETE', `/tabs/${id}`)
})

test('a tab the user closed is gone and its call ends', async (t) => {
  const { agent, site, shown } = await setup(t)
  const { id } = await agent.openTab('work', `${site.url}/`)
  const calling = agent.fails(404, 'tab_not_found', 'POST', `/tabs/${id}/navigate`, { body: { url: `${site.url}/never` } })
  await (await shown('/never')).close()
  await calling
  await agent.fails(404, 'tab_not_found', 'DELETE', `/tabs/${id}`)
  assert.deepEqual(await agent.tabs('work'), [])
})

test('a tab the user closed leaves the other tab and the browser alone', async (t) => {
  const { engine, agent, site, profileId, shown } = await setup(t)
  const { id } = await agent.openTab('work', `${site.url}/`)
  const { id: other } = await agent.openTab('work', `${site.url}/`)
  const calling = agent.fails(404, 'tab_not_found', 'POST', `/tabs/${id}/navigate`, { body: { url: `${site.url}/never` } })
  const page = await shown('/never')
  const closed = Date.now()
  await page.close()
  await calling
  assert.ok(Date.now() - closed < 1_700, `${Date.now() - closed} ms`)
  assert.equal((await agent.navigate(other, `${site.url}/nothing`)).title, 'Not found')
  assert.equal(engine.profile(profileId)?.status, 'running')
  assert.equal(engine.driver.launches, 1)
})

test('a call whose time ends right after the user closed its tab says that the tab is gone', async (t) => {
  const { engine, agent, site, profileId, shown } = await setup(t)
  const { id } = await agent.openTab('work', `${site.url}/`)
  await agent.openTab('work', `${site.url}/`)
  const started = performance.now()
  const calling = agent.fails(404, 'tab_not_found', 'POST', `/tabs/${id}/navigate`, { body: { url: `${site.url}/never`, timeoutMs: 700 } })
  const page = await shown('/never')
  await sleep(Math.max(0, started + 100 - performance.now()))
  const closed = performance.now()
  await page.close()
  await calling
  const tookMs = performance.now() - closed
  assert.ok(tookMs < 1_000, `${tookMs} ms`)
  assert.equal(engine.profile(profileId)?.status, 'running')
})

test('a question about a tab that a call opened is withdrawn as soon as the user closes the tab of the call', async (t) => {
  const { engine, agent, site, page } = await setup(t)
  const popup = given('<form method="post" action="/posted"><input name="q" value="1"></form><script>setTimeout(() => document.forms[0].requestSubmit(), 500)</script>')
  const path = given(`<a id="open" href="${popup.replaceAll('"', '&quot;')}" target="_blank">Open</a>`)
  const { id } = await agent.openTab('work', site.url + path)
  // The wait keeps the call open until the question is there.
  const actions = [{ type: 'click', selector: '#open' }, { type: 'wait', ms: 10_000 }]
  const calling = agent.fails(404, 'tab_not_found', 'POST', `/tabs/${id}/actions`, { body: { actions } })
  await waitFor('the question', () => engine.state.approvals.length === 1)
  const other = (await agent.tabs('work')).find((one) => one.id !== id)
  assert.ok(other)
  await page(path).close()
  // Far less than the call on the closed tab waits for its reason.
  await sleep(150)
  const open = engine.state.approvals.length
  const { status, body } = await agent.call('GET', `/tabs/${other.id}/content`)
  assert.equal(status, 200, JSON.stringify(body))
  assert.equal(open, 0)
  await calling
  assert.deepEqual(site.posts, [])
})

test('the profile stops after the user closed the last tab and a new tab starts the browser again', async (t) => {
  const { engine, agent, site, profileId, shown } = await setup(t)
  const { id } = await agent.openTab('work', `${site.url}/`)
  const calling = agent.fails(404, 'tab_not_found', 'POST', `/tabs/${id}/navigate`, { body: { url: `${site.url}/never` } })
  const last = await shown('/never')
  for (const page of engine.context(profileId).pages()) if (page !== last) await page.close()
  const started = Date.now()
  await last.close()
  await calling
  await waitFor('the profile to stop', () => engine.profile(profileId)?.status === 'stopped')
  assert.ok(Date.now() - started < 3_000, `${Date.now() - started} ms`)
  await agent.openTab('work', `${site.url}/`)
  assert.equal(engine.driver.launches, 2)
})

test('a tab that closes itself ends its call and leaves the call on another tab alone', async (t) => {
  const { agent, site, shown } = await setup(t)
  // The browser lets a page close its own tab only when a page has opened it.
  const popup = given('<button id="close" onclick="setTimeout(() => window.close(), 500)">Close</button>')
  const { id: other } = await agent.openTab('work', site.url + given(`<a id="open" href="${popup}" target="_blank" rel="opener">Open</a>`))
  assert.equal((await agent.call('POST', `/tabs/${other}/actions`, { body: { actions: [{ type: 'click', selector: '#open' }] } })).status, 200)
  await shown(popup)
  const id = await waitFor('the tab in the list', async () => ids(await agent.tabs('work')).find((one) => one !== other))
  let isOver = false
  // Longer than the click and the end of its call take together, also on a slow computer.
  const going = agent.navigate(other, `${site.url}/slow?ms=8000`).finally(() => (isOver = true))
  await waitFor('the other call', () => site.asked.includes('/slow'))
  const actions = [{ type: 'click', selector: '#close' }, { type: 'wait', ms: 10_000 }]
  const { index } = await agent.fails(404, 'tab_not_found', 'POST', `/tabs/${id}/actions`, { body: { actions } })
  assert.equal(index, 1, 'the wait was open')
  assert.equal(isOver, false)
  assert.equal((await going).title, 'Slow')
  assert.deepEqual(ids(await agent.tabs('work')), [other])
})

test('the last tab is replaced, so the browser goes on', async (t) => {
  const { engine, agent, site, profileId } = await setup(t)
  const [one, two] = [await agent.openTab('work', `${site.url}/`), await agent.openTab('work', `${site.url}/`)]
  const context = engine.context(profileId)
  await context.pages()[0]?.close()
  assert.equal(context.pages().length, 2)
  // At once: each of them sees the other tab.
  const closing = [one, two].map(({ id }) => agent.call('DELETE', `/tabs/${id}`))
  assert.deepEqual((await Promise.all(closing)).map(({ status }) => status), [204, 204])
  await waitFor('the new tab alone', () => context.pages().length === 1 && context.pages()[0]?.url() === 'about:blank')
  // Time for one too many.
  await sleep(700)
  assert.deepEqual(context.pages().map((page) => page.url()), ['about:blank'])
  assert.equal(engine.profile(profileId)?.status, 'running')
  assert.deepEqual(await agent.tabs('work'), [])
  await agent.openTab('work', `${site.url}/`)
  assert.equal(engine.driver.launches, 1)
})

test('a tab opened by a page gets an id, counts and is answered for', async (t) => {
  const { engine, agent, site, profileId, page } = await setup(t, { limits: { tabsPerProfile: 2 } })
  const { id } = await agent.openTab('work', `${site.url}/popup`)
  await sleep(300)
  // The browser's popup blocker holds back a tab that opens without a click.
  assert.deepEqual(ids(await agent.tabs('work')), [id])

  await page('/popup').click('#open')
  const tabs = await waitFor('the new tab', async () => {
    const all = await agent.tabs('work')
    return all.length === 2 && all[1]?.title === 'Alert' ? all : null
  })
  const [, popup] = tabs
  assert.deepEqual(popup, { id: popup?.id, profileId, url: `${site.url}/alert`, title: 'Alert', status: 200 })
  assert.equal(await page('/alert').innerText('#answer'), 'false')

  // Over the limit the next one is closed again.
  let next: Page | undefined
  engine.context(profileId).once('page', (opened) => (next = opened))
  await page('/popup').click('#open')
  await waitFor('the end of the next one', () => next?.isClosed())
  assert.equal((await agent.tabs('work')).length, 2)
  assert.equal(engine.context(profileId).pages().length, 3)

  // The page asks whether it may be left. That must not hold the tab.
  await page('/alert').click('body')
  assert.equal((await agent.navigate(popup?.id ?? '', `${site.url}/`)).title, 'Home')
  assert.equal((await agent.call('DELETE', `/tabs/${popup?.id}`)).status, 204)
})

for (const how of ['', '&noopener']) {
  test(`a tab whose opener closes itself at once belongs to the agent: ${how || 'with an opener'}`, async (t) => {
    const { engine, agent, site, profileId, page, shown, dataDir } = await setup(t)
    for (let n = 1; n <= 3; n++) {
      // The browser lets a page close only a tab that a page has opened, so the closing one is a popup.
      const { id } = await agent.openTab('work', `${site.url}/popup`)
      await page('/popup').evaluate(`document.getElementById('open').href = '/opener?close${how}'`)
      await page('/popup').click('#open')
      const opener = await shown(`/opener?close${how}`)
      await waitFor('the opener to get its id', async () => (await agent.tabs('work')).length === 2)
      await opener.click('button').catch(() => {})
      await waitFor('the opener to close', () => opener.isClosed())
      await waitFor('the last tab', () => site.asked.filter((path) => path === '/surprise').length === n)
      // The site is asked before the engine has the tab in its list.
      await waitFor('the last tab among those of the agent', async () => (await agent.tabs('work')).length === 2)
      await sleep(700)
      const tabs = await agent.tabs('work')
      assert.deepEqual(tabs.map(({ url }) => url), [`${site.url}/popup`, `${site.url}/surprise`])
      // Nothing else is open, beside the tab the browser starts with.
      assert.equal(engine.context(profileId).pages().length, 3)
      for (const tab of await agent.tabs('work')) await agent.call('DELETE', `/tabs/${tab.id}`)
      await agent.fails(404, 'tab_not_found', 'DELETE', `/tabs/${id}`)
    }
    assert.equal(engine.context(profileId).pages().length, 1)
    assert.equal(existsSync(join(dataDir, 'downloads')), false)
  })
}

test('a new tab with an open question belongs to the agent, also when its opener is gone', async (t) => {
  const { engine, agent, site, profileId, page } = await setup(t)
  const asks = given('<script>document.title = confirm("Sure?")</script>')
  const path = given(`<a href="${asks}" target="_blank" rel="opener">Open</a>`)
  await agent.openTab('work', site.url + path)
  // What the browser library says when the opener is gone. By then the question of the new tab is open.
  engine.context(profileId).prependListener('page', (popup) => {
    popup.opener = async () => {
      await sleep(500)
      return null
    }
  })
  await page(path).click('a')
  await waitFor('the new tab with its answer', async () => (await agent.tabs('work')).some(({ title }) => title === 'false'), 5_000)
})

test('a sign-in that goes from one popup to the next stays in the hands of the agent', async (t) => {
  const { engine, agent, site, profileId, page, shown, dataDir } = await setup(t, { limits: { tabsPerProfile: 3 } })
  const { id } = await agent.openTab('work', `${site.url}/popup`)
  await page('/popup').evaluate(`document.getElementById('open').href = '/opener?close'`)
  await page('/popup').click('#open')
  const first = await shown('/opener?close')
  await waitFor('the first popup to get its id', async () => (await agent.tabs('work')).length === 2)
  await first.click('button').catch(() => {})
  const second = await waitFor('the second popup', async () => (await agent.tabs('work')).find(({ url }) => url === `${site.url}/surprise`))
  assert.ok(first.isClosed())
  assert.equal(second.profileId, profileId)
  assert.deepEqual(ids(await agent.tabs('work')), [id, second.id])

  // It works like every other tab and counts.
  await sleep(500)
  assert.equal(existsSync(join(dataDir, 'downloads')), false)
  assert.equal((await agent.navigate(second.id, `${site.url}/`)).title, 'Home')
  await agent.openTab('work', `${site.url}/`)
  await agent.fails(429, 'too_many_tabs', 'POST', '/profiles/work/tabs', { body: { url: `${site.url}/` } })
  assert.equal(engine.context(profileId).pages().length, 4)
})

for (const forgotten of [false, true]) {
  test(`a tab that opens while the API closes its opener is closed too: ${forgotten ? 'opener forgotten' : 'opener known'}`, async (t) => {
    const { engine, agent, site, profileId, page } = await setup(t)
    const { id } = await agent.openTab('work', `${site.url}/opener?ms=300`)
    // What the browser library says when the opener is gone before the new tab is reported.
    if (forgotten) engine.context(profileId).prependListener('page', (popup) => (popup.opener = () => Promise.resolve(null)))
    const opener = page('/opener?ms=300')
    // A close that takes a while, so that the page still opens its tab.
    const close = opener.close.bind(opener)
    opener.close = async () => {
      await sleep(1_000)
      await close()
    }
    await opener.click('button')
    assert.equal((await agent.call('DELETE', `/tabs/${id}`)).status, 204)
    assert.ok(site.asked.includes('/surprise'))
    await waitFor('the tabs to close', () => engine.context(profileId).pages().length === 1, 2_000)
    assert.deepEqual(await agent.tabs('work'), [])
  })
}

test('a tab opened by a page closes when no call touches it', async (t) => {
  // Long enough for a slow computer to open both and to look at them.
  const idleTabMs = 5_000
  const { engine, agent, site, profileId, page } = await setup(t, { limits: { idleTabMs } })
  const began = Date.now()
  const { id } = await agent.openTab('work', `${site.url}/popup`)
  await page('/popup').click('#open')
  const popup = await waitFor('the new tab', async () => ids(await agent.tabs('work')).find((one) => one !== id))
  await waitFor('both tabs to close', () => engine.context(profileId).pages().length === 1)
  const took = Date.now() - began
  assert.ok(took >= idleTabMs, `${took} ms`)
  await agent.fails(404, 'tab_not_found', 'DELETE', `/tabs/${popup}`)
})

test('a dialog does not stop a navigation', async (t) => {
  const { agent, site, page } = await setup(t)
  assert.equal((await agent.openTab('work', `${site.url}/alert`, { timeoutMs: 5_000 })).title, 'Alert')
  assert.equal(await page('/alert').innerText('#answer'), 'false')
})

test('a download in the tab of an agent is cancelled and leaves no file', async (t) => {
  const { agent, site, dataDir, page } = await setup(t)
  const { id } = await agent.openTab('work', `${site.url}/download`)
  await page('/download').click('a')
  const body = { url: `${site.url}/files/report.txt` }
  const { message, tabId } = await agent.fails(502, 'navigation_failed', 'POST', `/tabs/${id}/navigate`, { body })
  assert.match(message, /download/)
  assert.equal(tabId, id)
  await sleep(500)
  const files = readdirSync(join(dataDir, 'tmp'), { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
  assert.deepEqual(files, [])
  assert.equal(existsSync(join(dataDir, 'downloads')), false)
})

for (const [what, errorStatus, code, end] of [
  ['closing the profile', 404, 'tab_not_found', ({ engine, profileId }) => engine.ok({ type: 'profile.close', profileId })],
  ['deleting the profile', 404, 'tab_not_found', ({ engine, profileId }) => engine.ok({ type: 'profiles.delete', profileId })],
  ['the browser ending by itself', 502, 'browser_ended', ({ engine, profileId }) => process.kill(engine.profile(profileId)?.pid ?? 0, 'SIGTERM')],
  [
    'the user quitting the browser',
    502,
    'browser_ended',
    async ({ engine, profileId }) => {
      const browser = await engine.context(profileId).browser()?.newBrowserCDPSession()
      void browser?.send('Browser.close').catch(() => {})
    },
  ],
] as Array<[string, number, string, (setup: Setup) => unknown]>) {
  test(`${what} ends its tabs and their calls`, async (t) => {
    // A browser that is ended from outside can't remove its own temporary files. Here they go with
    // the test's folder.
    setEnvironment(t, { TMPDIR: tempDir(t) })
    const all = await setup(t)
    const { engine, agent, site, profileId, shown } = all
    const { id } = await agent.openTab('work', `${site.url}/`)
    const { id: other } = await agent.openTab('work', `${site.url}/`)
    const call = (tabId: string, path: string) => agent.fails(errorStatus, code, 'POST', `/tabs/${tabId}/navigate`, { body: { url: site.url + path } })
    const calls = [call(id, '/never'), call(other, '/never?n=2')]
    await Promise.all([shown('/never'), shown('/never?n=2')])
    // It waits for the one before it on the same tab.
    calls.push(call(id, '/'))
    await sleep(100)
    const started = Date.now()
    await Promise.all([end(all), ...calls])
    assert.ok(Date.now() - started < 5_000)
    await agent.fails(404, 'tab_not_found', 'DELETE', `/tabs/${id}`)
    const status = (await agent.call('GET', '/status')).body as { tabs: number }
    assert.equal(status.tabs, 0)
    if (what === 'deleting the profile') return
    // A new tab starts the browser again.
    await waitFor('the profile to stop', () => engine.profile(profileId)?.status === 'stopped')
    await agent.openTab('work', `${site.url}/`)
  })
}

for (const lateMs of [600, 750]) {
  test(`a browser that reports its end ${lateMs} ms after it closed its tabs ends their calls as one that ended`, async (t) => {
    const all = await setup(t)
    const { agent, site, shown } = all
    const { id } = await agent.openTab('work', `${site.url}/`)
    const { id: other } = await agent.openTab('work', `${site.url}/`)
    const call = (tabId: string, path: string) => agent.fails(502, 'browser_ended', 'POST', `/tabs/${tabId}/navigate`, { body: { url: site.url + path } })
    const calls = [call(id, '/never'), call(other, '/never?n=2')]
    await Promise.all([shown('/never'), shown('/never?n=2')])
    await Promise.all([quitLate(all, lateMs), ...calls])
  })
}

test('an earlier moment without a tab does not hide that the browser ended', async (t) => {
  const all = await setup(t)
  const { engine, agent, site, profileId, shown } = all
  await agent.openTab('work', `${site.url}/`)
  await Promise.all(engine.context(profileId).pages().map((page) => page.close()))
  const empty = performance.now()
  const { id } = await agent.openTab('work', `${site.url}/`)
  const calling = agent.fails(502, 'browser_ended', 'POST', `/tabs/${id}/navigate`, { body: { url: `${site.url}/never` } })
  await shown('/never')
  // The engine closes a browser that was without a tab for 1.5 seconds. That time, counted from the first moment
  // without one, ends here between the close of the new tab and the end of the browser.
  await sleep(Math.max(0, empty + 1_420 - performance.now()))
  await Promise.all([quitLate(all, 60), calling])
  assert.equal(engine.driver.launches, 1)
})

test('a tab of the user that comes and goes starts the time without a tab anew', async (t) => {
  const { engine, profileId } = await setup(t)
  await engine.ok({ type: 'profile.open', profileId })
  const context = engine.context(profileId)
  await Promise.all(context.pages().map((page) => page.close()))
  // The engine closes a browser that was without a tab for 1.5 seconds.
  await sleep(1_000)
  await (await context.newPage()).close()
  const closed = performance.now()
  await sleep(1_000)
  assert.equal(engine.profile(profileId)?.status, 'running')
  await waitFor('the profile to stop', () => engine.profile(profileId)?.status === 'stopped', closed + 2_500 - performance.now())
})

test('every kind of call says that the browser ended, also when that is known late', async (t) => {
  const all = await setup(t)
  const { engine, agent, site, profileId, page, shown } = all
  type Kind = [what: string, path: string, start: (id: string) => Promise<Array<Promise<unknown>>>]
  const ends = (method: string, path: string, body?: object) => agent.fails(502, 'browser_ended', method, path, body && { body })
  const kinds: Kind[] = [
    [
      'a navigation and a call that waits for it',
      '/',
      async (id) => {
        const loading = ends('POST', `/tabs/${id}/navigate`, { url: `${site.url}/never` })
        await shown('/never')
        return [loading, ends('POST', `/tabs/${id}/navigate`, { url: `${site.url}/` })]
      },
    ],
    [
      'reading a page that hangs',
      '/login',
      async (id) => {
        page('/login').evaluate('setTimeout(() => { for (;;); })').catch(() => {})
        await sleep(300)
        return [ends('GET', `/tabs/${id}/content`)]
      },
    ],
    [
      'a capture',
      '/login',
      async (id) => {
        const tab = page('/login')
        let isTaking = false
        // The picture takes until the tab is gone. The browser library then says so.
        onPicture(tab, async (request, take) => {
          isTaking = true
          await new Promise<void>((resolve) => tab.once('close', () => resolve()))
          return take(request)
        })
        const capturing = ends('POST', `/tabs/${id}/capture`, { format: 'png', fullPage: false })
        await waitFor('the picture', () => isTaking)
        return [capturing]
      },
    ],
    [
      'a wait for a time',
      '/login',
      (id) => Promise.resolve([ends('POST', `/tabs/${id}/actions`, { actions: [{ type: 'wait', ms: 10_000 }] })]),
    ],
    [
      'a wait until an element is gone',
      '/login',
      async (id) => {
        const { elements } = (await agent.call('GET', `/tabs/${id}/content`)).body as PageContent
        return [ends('POST', `/tabs/${id}/actions`, { actions: [{ type: 'wait', ref: elements[0]?.ref, state: 'detached' }] })]
      },
    ],
  ]
  for (const [what, path, start] of kinds) {
    await t.test(what, async () => {
      const { id } = await agent.openTab('work', site.url + path)
      const calls = await start(id)
      await sleep(300)
      // Later than a call waits by itself for the reason of a closed tab.
      await Promise.all([quitLate(all, 300), ...calls])
      await waitFor('the profile to stop', () => engine.profile(profileId)?.status === 'stopped')
    })
  }
})

test('a browser that ends without an answer about a new tab holds up nothing', async (t) => {
  const { engine, agent, site, profileId } = await setup(t)
  await engine.ok({ type: 'profile.open', profileId })
  const context = engine.context(profileId)
  // The browser takes the call and the library never reports the tab, as when the browser ends at the wrong moment.
  // That moment is rare.
  let asked = false
  context.waitForEvent = (() => {
    asked = true
    return new Promise(() => {})
  }) as unknown as typeof context.waitForEvent
  const calling = agent.fails(503, 'shutting_down', 'POST', '/profiles/work/tabs', { body: { url: `${site.url}/` } })
  await waitFor('the new tab', () => asked)
  const started = Date.now()
  assert.equal(await engine.engine.stop(), true)
  assert.ok(Date.now() - started < 3_000, `${Date.now() - started} ms`)
  await calling
})

test('a changed token ends a running navigation and leaves the tab', async (t) => {
  const { engine, agent, site, shown } = await setup(t)
  const { id } = await agent.openTab('work', `${site.url}/`)
  const body = { url: `${site.url}/never` }
  const running = agent.fails(401, 'unauthorized', 'POST', `/tabs/${id}/navigate`, { body })
  await shown('/never')
  const queued = agent.fails(401, 'unauthorized', 'POST', `/tabs/${id}/navigate`, { body })
  await sleep(100)
  const token = 'new-token-9876543210-9876543210-9876543210'
  await engine.ok({ type: 'settings.update', token })
  await Promise.all([running, queued])
  const answer = await agent.call('POST', `/tabs/${id}/navigate`, { body: { url: `${site.url}/` }, token })
  assert.equal(answer.status, 200)
})
