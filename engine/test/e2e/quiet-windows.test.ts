import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import type { BrowserContext, CDPSession } from 'patchright'
import type { PageContent } from '../../src/content.ts'
import type { LaunchOptions } from '../../src/browser/driver.ts'
import { PatchrightDriver } from '../../src/browser/patchright.ts'
import { setLogLevel } from '../../src/log.ts'
import type { Site } from '../site/server.ts'
import { SECTION } from '../site/server.ts'
import type { CaptureSetup } from '../helpers/capture.ts'
import { checkLongPage, measureColours, setupCaptures, windowOf } from '../helpers/capture.ts'
import { onCleanup, tempDir } from '../helpers/cleanup.ts'
import { BROWSERS_DIR, SANDBOX } from '../helpers/environment.ts'
import { loadLibrary } from '../helpers/library.ts'
import { captureLog } from '../helpers/log.ts'
import { decodePng } from '../helpers/png.ts'
import type { Page } from '../helpers/user.ts'
import { firstTab, moveWindow, placeOf, windowIdOf } from '../helpers/user.ts'
import { browsersIn, waitFor } from '../helpers/wait.ts'

const NO_FIRST_WINDOW = ' --no-startup-window'
const NOT_IN_BACKGROUND = / warn a new tab was not made in the background, it comes to the front /g

const openWindow = ({ engine, profileId }: CaptureSetup): Promise<unknown> => engine.ok({ type: 'profile.open', profileId })
/** The status of an answer that made a tab. Of any other answer the whole of it, so that a red run says which error it was. */
const made = ({ status, body }: { status: number; body: unknown }): unknown => (status === 201 ? status : { status, body })

/** What a driver needs to start a browser with a window. */
function launchOptions(t: TestContext): LaunchOptions {
  return { userDataDir: tempDir(t), downloadsDir: tempDir(t), sandbox: SANDBOX, keychain: 'mock', headless: false, browser: 'own' }
}

type Send = (method: string, params?: object) => Promise<unknown>

/** Runs the hook for every browser that starts from here on, before the engine has it. */
async function onLaunch(t: TestContext, hook: (context: BrowserContext) => unknown): Promise<void> {
  const { chromium } = await loadLibrary()
  const launch = chromium.launchPersistentContext.bind(chromium)
  t.mock.method(chromium, 'launchPersistentContext', async (...args: Parameters<typeof launch>) => {
    const context = await launch(...args)
    await hook(context)
    return context
  })
}

type BrowserHook = (method: string, send: () => Promise<unknown>, session: CDPSession, context: BrowserContext) => Promise<unknown>

/** Puts the hook between the engine and every connection to a browser itself that is made from here on. */
async function onBrowserCall(t: TestContext, hook: BrowserHook): Promise<void> {
  await onLaunch(t, (context) => {
    const browser = context.browser()
    assert.ok(browser)
    const connect = browser.newBrowserCDPSession.bind(browser)
    browser.newBrowserCDPSession = async () => {
      const session = await connect()
      const send = session.send.bind(session) as Send
      return Object.assign(session, { send: (method: string, params?: object) => hook(method, () => send(method, params), session, context) })
    }
  })
}

/** Lets no tab that is open now answer when it is asked to come to the front. */
function silenceTabs(context: BrowserContext): void {
  for (const page of context.pages()) page.bringToFront = () => new Promise(() => {})
}

/**
 * Closes the next tab, or this many of them, as soon as the browser reports it. Returns the time at which it has asked
 * for the last close so far.
 */
async function closeNextTab(context: BrowserContext, count = 1): Promise<() => number> {
  const browser = await context.browser()?.newBrowserCDPSession()
  assert.ok(browser)
  // The tabs that are there are reported before the answer.
  await browser.send('Target.setDiscoverTargets', { discover: true })
  let left = count
  let closedAt = NaN
  browser.on('Target.targetCreated', ({ targetInfo: { targetId, type } }) => {
    if (left === 0 || type !== 'page') return
    left--
    closedAt = Date.now()
    browser.send('Target.closeTarget', { targetId }).catch(() => {})
  })
  return () => closedAt
}

/** Lets a page of the user stand still: its script waits for an answer that never comes. */
async function blockPage(page: Page, site: Site): Promise<void> {
  await page.goto(`${site.url}/`)
  await page.evaluate(`setTimeout(() => { const request = new XMLHttpRequest(); request.open('GET', '/silent', false); request.send() })`)
  await waitFor('the page to stand still', () => site.asked.includes('/silent'))
}

/** The user quits the browser as soon as it reports its next tab. All tabs close and the end comes this much later. */
async function quitAtNextTab(context: BrowserContext, lateMs: number): Promise<void> {
  const browser = await context.browser()?.newBrowserCDPSession()
  assert.ok(browser)
  await browser.send('Target.setDiscoverTargets', { discover: true })
  let isQuitting = false
  const quit = async (): Promise<void> => {
    const { targetInfos } = await browser.send('Target.getTargets')
    const tabs = targetInfos.filter(({ type }) => type === 'page')
    await Promise.all(tabs.map(({ targetId }) => browser.send('Target.closeTarget', { targetId })))
    await waitFor('the tabs to close', () => context.pages().length === 0)
    await sleep(lateMs)
    await browser.send('Browser.close')
  }
  browser.on('Target.targetCreated', ({ targetInfo: { type } }) => {
    if (isQuitting || type !== 'page') return
    isQuitting = true
    quit().catch(() => {})
  })
}

/** The user quits the browser. Its tabs close at once. The end comes this much later, or as the browser makes it. */
async function quitNow(context: BrowserContext, lateMs: number | null): Promise<void> {
  const browser = await context.browser()?.newBrowserCDPSession()
  assert.ok(browser)
  const quit = (): Promise<unknown> => browser.send('Browser.close').catch(() => {})
  if (lateMs === null) return void quit()
  await Promise.all(context.pages().map((page) => page.close()))
  void sleep(lateMs).then(quit)
}

/**
 * Does something at the moment when the engine has seen the next new tab open and asks for its id once more, to
 * remember the tab. That question goes on when the tab is closed. Returns whether the moment has come.
 */
function whileRemembered(context: BrowserContext, act: (page: Page) => Promise<unknown>): () => boolean {
  const before = new Set<unknown>(context.pages())
  const connect = context.newCDPSession.bind(context)
  let questions = 0
  let hasCome = false
  context.newCDPSession = async (target) => {
    // The first two questions are whether it is the tab that was asked for and whether a page has opened it.
    if (before.has(target) || ++questions !== 3) return connect(target)
    const page = target as Page
    hasCome = !page.isClosed()
    await act(page)
    await waitFor('the end of the new tab', () => page.isClosed())
    return connect(target)
  }
  return () => hasCome
}

/** How often the engine asks the library for a tab the plain way from here on. */
function plainTabs(context: BrowserContext): () => number {
  let count = 0
  const make = context.newPage.bind(context)
  context.newPage = () => {
    count++
    return make()
  }
  return () => count
}

test('each tab of an agent is alone in its window', async (t) => {
  const all = await setupCaptures(t)
  const { engine, agent, site, profileId } = all
  await openWindow(all)
  for (let n = 0; n < 2; n++) await agent.openTab('work', `${site.url}/`)
  const context = engine.context(profileId)
  const windows = await Promise.all(context.pages().map((page) => windowIdOf(context, page)))
  assert.equal(windows.length, 3)
  assert.equal(new Set(windows).size, 3, windows.join())
})

test('a tab that a page of the user opens meanwhile is not given to an agent', async (t) => {
  const all = await setupCaptures(t)
  const { engine, agent, site, profileId } = all
  await openWindow(all)
  const context = engine.context(profileId)
  const user = firstTab(context)
  await user.goto(`${site.url}/`)
  const asked = Array.from({ length: 20 }, (_, n) => `${site.url}/?asked=${n}`)
  let isDone = false
  const opening = (async () => {
    const ids: string[] = []
    try {
      for (const url of asked) {
        const tab = await agent.openTab('work', url)
        assert.equal(tab.url, url)
        ids.push(tab.id)
      }
    } finally {
      isDone = true
    }
    return ids
  })()
  const popups: Page[] = []
  user.on('popup', (popup) => popups.push(popup))
  // The engine would lead a tab that it took elsewhere.
  const check = async (n: number): Promise<void> => {
    const popup = await waitFor(`the tab ${n} of the page`, () => popups[n])
    // A failure says where the tab is: one that the engine took has the address of an agent, one that did not load has none.
    await popup.waitForURL(`${site.url}/?popup=${n}`).catch(async (error: Error) => {
      const state = await Promise.race([popup.evaluate<string>('document.readyState'), sleep(2_000, 'no answer')]).catch(() => 'no answer')
      const urls = context.pages().map((page) => page.url().replace(site.url, ''))
      throw new Error(`the tab ${n} of the page is at "${popup.url().replace(site.url, '')}" (${popup.isClosed() ? 'closed' : state}), all tabs: ${urls.join(' ')}`, { cause: error })
    })
    await popup.close()
  }
  let count = 0
  while (!isDone) {
    const url = `${site.url}/?popup=${count++}`
    // In the world of the page and with the gesture of a user. Without one the browser blocks the tab.
    await user.evaluate(`void window.open(${JSON.stringify(url)})`, undefined, { isolatedContext: false })
    if (count > 10) await check(count - 11)
  }
  const ids = await opening
  for (let n = Math.max(0, count - 10); n < count; n++) await check(n)
  assert.ok(count >= 10, `${count} tabs were opened by the page`)
  // Every tab that was made for the agent is used and each id leads to the address that was asked for.
  assert.deepEqual(context.pages().map((page) => page.url()).sort(), [`${site.url}/`, ...asked].sort())
  assert.deepEqual((await agent.tabs('work')).map(({ id, url }) => [id, url]), ids.map((id, n) => [id, asked[n]]))
})

test('a tab that a page of the user opens and that closes at once is not given to an agent', async (t) => {
  const all = await setupCaptures(t)
  const { engine, agent, site, profileId } = all
  await openWindow(all)
  const context = engine.context(profileId)
  const user = firstTab(context)
  await user.goto(`${site.url}/`)
  const browser = await context.browser()?.newBrowserCDPSession()
  assert.ok(browser)
  await browser.send('Target.setDiscoverTargets', { discover: true })
  let closed = 0
  browser.on('Target.targetCreated', ({ targetInfo: { targetId, type, openerId } }) => {
    if (type !== 'page' || openerId === undefined) return
    closed++
    browser.send('Target.closeTarget', { targetId }).catch(() => {})
  })
  let isDone = false
  const popping = (async () => {
    while (!isDone) {
      // In the world of the page and with the gesture of a user. Without one the browser blocks the tab.
      await user.evaluate(`void window.open('/?popup')`, undefined, { isolatedContext: false })
      await sleep(3)
    }
  })()
  const asked = Array.from({ length: 20 }, (_, n) => `${site.url}/?asked=${n}`)
  const answers: unknown[] = []
  try {
    for (const url of asked) {
      const { status, body } = await agent.call('POST', '/profiles/work/tabs', { body: { url } })
      answers.push([status, (body as { tab?: { url: string } }).tab?.url])
    }
  } finally {
    isDone = true
    await popping
  }
  assert.deepEqual(answers, asked.map((url) => [201, url]))
  assert.ok(closed >= 20, `${closed} tabs of the page were closed`)
  await waitFor('the end of the tabs of the page', () => context.pages().every((page) => !page.url().includes('popup')))
  assert.deepEqual(context.pages().map((page) => page.url()).sort(), [`${site.url}/`, ...asked].sort())
})

test('a browser with a window starts without its first window and has one empty tab', async (t) => {
  const all = await setupCaptures(t)
  const { engine, agent, site, profileId, tmpDir, newest } = all
  await openWindow(all)
  const [line = ''] = browsersIn(join(tmpDir, '..'))
  assert.ok(line.includes(NO_FIRST_WINDOW), line)
  const browser = await engine.context(profileId).browser()?.newBrowserCDPSession()
  const { targetInfos = [] } = (await browser?.send('Target.getTargets')) ?? {}
  assert.deepEqual(targetInfos.filter(({ type }) => type === 'page').map(({ url }) => url), ['about:blank'])

  // The next tab is drawn: what loads on scroll is in its picture.
  const onScreen = await measureColours(all)
  const { id } = await agent.openTab('work', `${site.url}/long?n=6`)
  const { height, scale } = await windowOf(newest())
  const image = decodePng((await agent.capture(`/tabs/${id}/capture`, { format: 'png' })).bytes)
  assert.equal(image.height, 6 * SECTION * scale)
  checkLongPage(image, onScreen, { count: 6, windowHeight: height, scale })
})

test('a browser starts with its first window when the library can not make the first tab', async (t) => {
  const options = launchOptions(t)
  const driver = new PatchrightDriver({ browsersDir: BROWSERS_DIR, tmpDir: tempDir(t), startQuietly: () => false })
  const session = await driver.launch(options)
  onCleanup(t, () => session.close())
  const [line = ''] = browsersIn(options.userDataDir)
  assert.ok(line !== '' && !line.includes(NO_FIRST_WINDOW), line)
  assert.deepEqual(session.context.pages().map((page) => page.url()), ['about:blank'])
})

test('a folder whose start was ended can be started again', async (t) => {
  const log = captureLog(t)
  const driver = new PatchrightDriver({ browsersDir: BROWSERS_DIR, tmpDir: tempDir(t) })
  const options = launchOptions(t)
  // There is no browser yet. A start that is on its way would end by this.
  driver.kill(options.userDataDir, 'own')
  assert.match(log(), / warn the browser process was not found /)
  const session = await driver.launch(options)
  onCleanup(t, () => session.close())
  assert.equal(browsersIn(options.userDataDir).length, 1)
  await session.close()
  assert.deepEqual(browsersIn(options.userDataDir), [])
})

test('a start fails at once when the browser refuses its first tab', async (t) => {
  const options = launchOptions(t)
  const driver = new PatchrightDriver({ browsersDir: BROWSERS_DIR, tmpDir: tempDir(t) })
  const first = await driver.launch(options)
  // The class behind every connection of the library to a part of the browser.
  const { _connection: connection } = first.context as unknown as { _connection: { toImpl(one: unknown): { _browser: { _session: object } } } }
  const sessions = Object.getPrototypeOf(connection.toImpl(first.context)._browser._session) as { send: Send }
  await first.close()
  const { send } = sessions
  let refused = 0
  t.mock.method(sessions, 'send', function (this: unknown, method: string, params?: object) {
    if (method !== 'Target.createTarget') return send.call(this, method, params)
    refused++
    return Promise.reject(new Error('refused'))
  })
  const started = Date.now()
  const starting = driver.launch(options)
  // A browser that starts all the same would keep this file from ending.
  onCleanup(t, () => starting.then((session) => session.close(), () => {}))
  await assert.rejects(starting, { name: 'LaunchError', reason: 'unknown' })
  assert.ok(Date.now() - started < 10_000, `${Date.now() - started} ms`)
  assert.equal(refused, 1)
  assert.deepEqual(browsersIn(options.userDataDir), [])
})

test('a browser that ends while an agent opens a tab gives an error and no warning about the tab', async (t) => {
  await onBrowserCall(t, async (method, send, session, context) => {
    if (method !== 'Target.createTarget') return send()
    // The user quits the browser at this moment. The refusal comes when its end is known.
    const ended = new Promise((resolve) => context.once('close', resolve))
    await session.send('Browser.close').catch(() => {})
    await ended
    throw new Error('refused')
  })
  const all = await setupCaptures(t)
  const { engine, agent, site, profileId } = all
  await openWindow(all)
  const plain = plainTabs(engine.context(profileId))
  const log = captureLog(t)
  const { status } = await agent.call('POST', '/profiles/work/tabs', { body: { url: `${site.url}/` } })
  assert.ok(status >= 500, String(status))
  // A browser that has ended is not asked again.
  assert.equal(plain(), 0)
  assert.doesNotMatch(log(), NOT_IN_BACKGROUND)
})

for (const [how, isFirst, holdMs] of [
  ['in a running browser', false, 0],
  ['the first of a start', true, 0],
  ['before the browser has said its id', false, 300],
] as const) {
  test(`a tab that is closed while it is made is answered as a closed tab: ${how}`, async (t) => {
    let closedAt = (): number => NaN
    if (isFirst) {
      await onLaunch(t, async (context) => {
        closedAt = await closeNextTab(context)
      })
    }
    if (holdMs > 0) {
      await onBrowserCall(t, async (method, send) => {
        const answer = await send()
        if (method === 'Target.createTarget') await sleep(holdMs)
        return answer
      })
    }
    const all = await setupCaptures(t)
    const { engine, agent, site, profileId } = all
    if (!isFirst) {
      await openWindow(all)
      closedAt = await closeNextTab(engine.context(profileId))
    }
    await agent.fails(404, 'tab_not_found', 'POST', '/profiles/work/tabs', { body: { url: `${site.url}/` } })
    // The engine waits a second for the news that the browser has ended. It waits once. The start of a browser is not
    // in this time, because it takes seconds on a slow computer. The rest is for the answer and for a late timer.
    const ms = Date.now() - closedAt()
    assert.ok(ms < 1_900, `${ms} ms`)
    const { id } = await agent.openTab('work', `${site.url}/`)
    assert.deepEqual((await agent.tabs('work')).map((tab) => tab.id), [id])
    assert.equal(engine.context(profileId).pages().length, 2)
    assert.equal(engine.driver.launches, 1)
  })
}

test('of eight new tabs of which four are closed at once, four open and four are answered as closed', async (t) => {
  const all = await setupCaptures(t)
  const { engine, agent, site, profileId } = all
  await openWindow(all)
  const context = engine.context(profileId)
  await closeNextTab(context, 4)
  // Each closed one waits a second for the news that the browser ended, and the calls behind it wait with it.
  const calls = Array.from({ length: 8 }, (_, n) => agent.call('POST', '/profiles/work/tabs', { body: { url: `${site.url}/?n=${n}` } }))
  const answers = await Promise.all(calls)
  assert.deepEqual(answers.map(({ status }) => status).sort(), [201, 201, 201, 201, 404, 404, 404, 404])
  assert.equal(context.pages().length, 5)
  assert.equal(engine.driver.launches, 1)
})

test('a browser that the user quits while a tab is made is started again', async (t) => {
  const all = await setupCaptures(t)
  const { engine, agent, site, profileId } = all
  await openWindow(all)
  const browser = await engine.context(profileId).browser()?.newBrowserCDPSession()
  assert.ok(browser)
  await browser.send('Target.setDiscoverTargets', { discover: true })
  browser.on('Target.targetCreated', ({ targetInfo: { type } }) => {
    if (type === 'page') browser.send('Browser.close').catch(() => {})
  })
  const log = captureLog(t)
  await agent.openTab('work', `${site.url}/`)
  assert.equal(engine.driver.launches, 2)
  // A browser that has ended did answer, so the log does not say that it did not.
  assert.doesNotMatch(log(), /did not answer/)
})

test('a browser that reports its end some time after it closed its tabs is started again', async (t) => {
  const all = await setupCaptures(t)
  const { engine, agent, site, profileId } = all
  await openWindow(all)
  const context = engine.context(profileId)
  const browser = await context.browser()?.newBrowserCDPSession()
  assert.ok(browser)
  await browser.send('Target.setDiscoverTargets', { discover: true })
  const quit = async (targetId: string): Promise<void> => {
    await Promise.all([browser.send('Target.closeTarget', { targetId }), firstTab(context).close()])
    await sleep(700)
    await browser.send('Browser.close')
  }
  browser.on('Target.targetCreated', ({ targetInfo: { targetId, type } }) => {
    if (type === 'page') quit(targetId).catch(() => {})
  })
  assert.equal(made(await agent.call('POST', '/profiles/work/tabs', { body: { url: `${site.url}/` } })), 201)
  assert.equal(engine.driver.launches, 2)
})

test('a browser whose other tab closes a moment after the new one and that reports its end later is started again', async (t) => {
  const all = await setupCaptures(t)
  const { engine, agent, site, profileId } = all
  await openWindow(all)
  const context = engine.context(profileId)
  const user = firstTab(context)
  const browser = await context.browser()?.newBrowserCDPSession()
  assert.ok(browser)
  await closeNextTab(context)
  const quit = async (): Promise<void> => {
    const page = await context.waitForEvent('page')
    await waitFor('the end of the new tab', () => page.isClosed())
    // The engine knows of the closed tab by now while the other one is still open.
    await sleep(20)
    assert.equal(context.pages().length, 1)
    await user.close()
    await sleep(400)
    await browser.send('Browser.close').catch(() => {})
  }
  const [answer] = await Promise.all([agent.call('POST', '/profiles/work/tabs', { body: { url: `${site.url}/` } }), quit()])
  assert.equal(made(answer), 201)
  assert.equal(engine.driver.launches, 2)
})

test('a browser that loses its tabs one after another while a tab is made is started again', async (t) => {
  const all = await setupCaptures(t)
  const { engine, agent, site, profileId } = all
  await openWindow(all)
  const context = engine.context(profileId)
  const second = await context.newPage()
  const browser = await context.browser()?.newBrowserCDPSession()
  assert.ok(browser)
  await browser.send('Target.setDiscoverTargets', { discover: true })
  // The first tab goes with the new one, the second one 100 ms later and the browser 100 ms after that. The second
  // tab is well and answers until then. The engine waits one second for the end of the browser, and a computer with
  // a lot to do needs most of that for the end alone.
  const quit = async (targetId: string): Promise<void> => {
    await Promise.all([browser.send('Target.closeTarget', { targetId }), firstTab(context).close()])
    await sleep(100)
    await second.close()
    await sleep(100)
    await browser.send('Browser.close')
  }
  let isQuitting = false
  browser.on('Target.targetCreated', ({ targetInfo: { targetId, type } }) => {
    if (isQuitting || type !== 'page') return
    isQuitting = true
    quit(targetId).catch(() => {})
  })
  const { status } = await agent.call('POST', '/profiles/work/tabs', { body: { url: `${site.url}/` } })
  assert.deepEqual([status, engine.driver.launches], [201, 2])
})

for (const [how, lateMs] of [
  ['and that ends at once', null],
  ['and that ends 300 ms after its tabs', 300],
] as const) {
  test(`a browser that the user quits while the engine remembers a new tab ${how} is started again`, async (t) => {
    const all = await setupCaptures(t)
    const { engine, agent, site, profileId } = all
    await openWindow(all)
    const context = engine.context(profileId)
    const hasCome = whileRemembered(context, () => quitNow(context, lateMs))
    const { status } = await agent.call('POST', '/profiles/work/tabs', { body: { url: `${site.url}/` } })
    assert.deepEqual([hasCome(), status, engine.driver.launches], [true, 201, 2])
  })
}

test('a tab that is closed while the engine remembers it is answered as a closed tab', async (t) => {
  const all = await setupCaptures(t)
  const { engine, agent, site, profileId } = all
  await openWindow(all)
  const hasCome = whileRemembered(engine.context(profileId), (page) => page.close())
  const started = Date.now()
  await agent.fails(404, 'tab_not_found', 'POST', '/profiles/work/tabs', { body: { url: `${site.url}/` } })
  assert.ok(Date.now() - started < 3_000, `${Date.now() - started} ms`)
  assert.deepEqual([hasCome(), engine.driver.launches], [true, 1])
})

for (const [what, again, expected] of [
  ['the tab of the second one is closed too', (_, page) => page.close(), [404, 'tab_not_found']],
  ['the user quits the second one too', (context) => quitNow(context, null), [502, 'browser_launch_failed']],
] as Array<[string, (context: BrowserContext, page: Page) => Promise<unknown>, [number, string]]>) {
  test(`a browser is started again only once when ${what}`, async (t) => {
    const moments: Array<() => boolean> = []
    await onLaunch(t, (context) => {
      const act = moments.length === 0 ? () => quitNow(context, null) : (page: Page) => again(context, page)
      moments.push(whileRemembered(context, act))
    })
    const all = await setupCaptures(t)
    const { engine, agent, site } = all
    await openWindow(all)
    await agent.fails(...expected, 'POST', '/profiles/work/tabs', { body: { url: `${site.url}/` } })
    assert.deepEqual(moments.map((hasCome) => hasCome()), [true, true])
    assert.equal(engine.driver.launches, 2)
  })
}

test('a browser that the user quits while another page stands still is started again', async (t) => {
  const all = await setupCaptures(t)
  const { engine, agent, site, profileId } = all
  await openWindow(all)
  const context = engine.context(profileId)
  await blockPage(firstTab(context), site)
  await quitAtNextTab(context, 100)
  assert.equal(made(await agent.call('POST', '/profiles/work/tabs', { body: { url: `${site.url}/` } })), 201)
  assert.equal(engine.driver.launches, 2)
})

test('a browser that the user quits with twenty tabs is started again', async (t) => {
  const all = await setupCaptures(t)
  const { engine, agent, site, profileId } = all
  await openWindow(all)
  const context = engine.context(profileId)
  while (context.pages().length < 19) await context.newPage()
  await Promise.all(context.pages().map((page) => page.goto(`${site.url}/`)))
  await quitAtNextTab(context, 100)
  assert.equal(made(await agent.call('POST', '/profiles/work/tabs', { body: { url: `${site.url}/` } })), 201)
  assert.equal(engine.driver.launches, 2)
})

test('a new tab that is closed at once beside a page that stands still is answered after a second', async (t) => {
  const all = await setupCaptures(t)
  const { engine, agent, site, profileId } = all
  await openWindow(all)
  const context = engine.context(profileId)
  await blockPage(firstTab(context), site)
  await closeNextTab(context)
  const started = Date.now()
  await agent.fails(404, 'tab_not_found', 'POST', '/profiles/work/tabs', { body: { url: `${site.url}/` } })
  // A page that does not answer can be one that a quit is closing, so the engine waits for the news of the end.
  // It waits once.
  const ms = Date.now() - started
  assert.ok(ms > 900 && ms < 1_900, `${ms} ms`)
  assert.equal(engine.driver.launches, 1)
})

test('a tab that comes later than the library waits is closed', async (t) => {
  let isAnswered = false
  await onBrowserCall(t, async (method, send) => {
    const answer = await send()
    if (method !== 'Target.createTarget') return answer
    await sleep(2_000)
    isAnswered = true
    return answer
  })
  const all = await setupCaptures(t)
  const { engine, agent, site, profileId } = all
  await openWindow(all)
  const context = engine.context(profileId)
  // The library waits 30 seconds when nobody says how long.
  context.setDefaultTimeout(1_000)
  const before = context.pages()
  assert.equal(before.length, 1)
  await agent.fails(504, 'timeout', 'POST', '/profiles/work/tabs', { body: { url: `${site.url}/`, timeoutMs: 500 } })
  await waitFor('the answer of the browser', () => isAnswered)
  await waitFor('the end of the late tab', () => context.pages().length === before.length, 3_000)
  assert.deepEqual(context.pages(), before)
  assert.deepEqual(await agent.tabs('work'), [])
})

test('the tab that replaces the last one is made in the background', async (t) => {
  const all = await setupCaptures(t)
  const { engine, agent, site, profileId, newest } = all
  await openWindow(all)
  const { id } = await agent.openTab('work', `${site.url}/`)
  const context = engine.context(profileId)
  await firstTab(context).close()
  const before = await windowIdOf(context, newest())
  const plain = plainTabs(context)
  assert.equal((await agent.call('DELETE', `/tabs/${id}`)).status, 204)
  assert.equal(plain(), 0)
  assert.deepEqual(context.pages().map((page) => page.url()), ['about:blank'])
  assert.notEqual(await windowIdOf(context, newest()), before)
})

test('the tab that replaces the last one can be closed at once', async (t) => {
  const all = await setupCaptures(t)
  const { engine, agent, site, profileId } = all
  await openWindow(all)
  const { id } = await agent.openTab('work', `${site.url}/`)
  const context = engine.context(profileId)
  await firstTab(context).close()
  await closeNextTab(context)
  assert.equal((await agent.call('DELETE', `/tabs/${id}`)).status, 204)
  assert.deepEqual(context.pages(), [])
  assert.deepEqual(await agent.tabs('work'), [])
})

for (const [when, moment] of [
  ['50 ms after the call', () => sleep(50)],
  [
    'as soon as that tab is closed',
    async (context) => {
      const page = await context.waitForEvent('page')
      await waitFor('the end of the new tab', () => page.isClosed())
    },
  ],
] as Array<[string, (context: BrowserContext) => Promise<unknown>]>) {
  test(`the last tab closes when the tab that replaces it is closed at once and the profile closes ${when}`, async (t) => {
    const all = await setupCaptures(t)
    const { engine, agent, site, profileId } = all
    await openWindow(all)
    const { id } = await agent.openTab('work', `${site.url}/`)
    const context = engine.context(profileId)
    await firstTab(context).close()
    await closeNextTab(context)
    const reached = moment(context)
    const closing = agent.call('DELETE', `/tabs/${id}`)
    await reached
    await engine.ok({ type: 'profile.close', profileId })
    const { status, body } = await closing
    assert.equal(status, 204, JSON.stringify(body))
  })
}

test('the last tab closes when the user quits the browser while the tab that replaces it is made', async (t) => {
  const all = await setupCaptures(t)
  const { engine, agent, site, profileId } = all
  await openWindow(all)
  const { id } = await agent.openTab('work', `${site.url}/`)
  const context = engine.context(profileId)
  await firstTab(context).close()
  const browser = await context.browser()?.newBrowserCDPSession()
  assert.ok(browser)
  await browser.send('Target.setDiscoverTargets', { discover: true })
  browser.on('Target.targetCreated', ({ targetInfo: { type } }) => {
    if (type === 'page') browser.send('Browser.close').catch(() => {})
  })
  const { status, body } = await agent.call('DELETE', `/tabs/${id}`)
  assert.equal(status, 204, JSON.stringify(body))
})

test('the close of the last tab fails when the browser does not answer about the tab that replaces it', async (t) => {
  let isSilent = false
  await onBrowserCall(t, (method, send) => (isSilent && method === 'Target.createTarget' ? new Promise(() => {}) : send()))
  const all = await setupCaptures(t)
  const { engine, agent, site, profileId } = all
  await openWindow(all)
  const { id } = await agent.openTab('work', `${site.url}/`)
  await firstTab(engine.context(profileId)).close()
  isSilent = true
  const log = captureLog(t)
  const started = Date.now()
  await agent.fails(500, 'internal', 'DELETE', `/tabs/${id}`)
  assert.ok(Date.now() - started > 4_900, `${Date.now() - started} ms`)
  assert.match(log(), / warn a tab was not closed error=Error code=browser_no_answer\n/)
})

const NO_ANSWER = 'The browser of this profile does not answer. Close it and try again.'

test('a tab for an agent fails when the running browser does not answer and the log says so', async (t) => {
  let isSilent = false
  await onBrowserCall(t, (method, send) => (isSilent && method === 'Target.createTarget' ? new Promise(() => {}) : send()))
  const all = await setupCaptures(t)
  const { agent, site, profileId } = all
  await openWindow(all)
  isSilent = true
  const log = captureLog(t)
  const { message } = await agent.fails(500, 'internal', 'POST', '/profiles/work/tabs', { body: { url: `${site.url}/` } })
  assert.equal(message, NO_ANSWER)
  assert.match(log(), new RegExp(` warn the browser of a profile did not answer profileId=${profileId} error=Error code=browser_no_answer\n`))
})

test('Open Browser fails when the running browser does not answer and the log says so', async (t) => {
  let isSilent = false
  await onBrowserCall(t, (method, send) => (isSilent && method === 'Target.createTarget' ? new Promise(() => {}) : send()))
  const all = await setupCaptures(t)
  const { engine, profileId } = all
  await openWindow(all)
  isSilent = true
  silenceTabs(engine.context(profileId))
  const log = captureLog(t)
  assert.equal(await engine.fails({ type: 'profile.open', profileId }, 'internal'), NO_ANSWER)
  assert.match(log(), new RegExp(` warn the browser of a profile did not answer profileId=${profileId} error=Error code=browser_no_answer\n`))
})

test('a tab for an agent fails when the browser does not answer right after its start and the log says so', async (t) => {
  await onBrowserCall(t, (method, send) => (method === 'Target.createTarget' ? new Promise(() => {}) : send()))
  const { agent, site, profileId } = await setupCaptures(t)
  const log = captureLog(t)
  await agent.fails(502, 'browser_launch_failed', 'POST', '/profiles/work/tabs', { body: { url: `${site.url}/` } })
  assert.match(log(), new RegExp(` warn the browser ended or hung right after its start profileId=${profileId} error=Error code=browser_no_answer\n`))
})

test('Open Browser fails when the browser does not answer right after its start and the log says so', async (t) => {
  await onBrowserCall(t, (method, send, _session, context) => {
    // The first call to a browser comes before the engine shows its window.
    silenceTabs(context)
    return method === 'Target.createTarget' ? new Promise(() => {}) : send()
  })
  const { engine, profileId } = await setupCaptures(t)
  const log = captureLog(t)
  await engine.fails({ type: 'profile.open', profileId }, 'browser_launch_failed')
  assert.match(log(), new RegExp(` warn the browser ended or hung right after its start profileId=${profileId} error=Error code=browser_no_answer\n`))
})

test('the close of a tab that does not close fails and the log says so', async (t) => {
  const all = await setupCaptures(t)
  const { agent, site, newest } = all
  // The tab of the user stays, so no other one has to come first.
  await openWindow(all)
  const { id } = await agent.openTab('work', `${site.url}/`)
  newest().close = () => new Promise(() => {})
  const log = captureLog(t)
  await agent.fails(500, 'internal', 'DELETE', `/tabs/${id}`)
  assert.match(log(), / warn a tab was not closed error=Error code=tab_not_closing\n/)
})

for (const isMovedLater of [false, true]) {
  const when = isMovedLater ? 'moved after the tabs were made' : 'moved before'
  test(`the window of the profile keeps its place over starts with tabs of agents: ${when}`, async (t) => {
    const all = await setupCaptures(t)
    const { engine, agent, site, profileId } = all
    let expected = { left: 150, top: 60, width: 800, height: 600 }
    const move = async (): Promise<void> => {
      const context = engine.context(profileId)
      await moveWindow(context, firstTab(context), expected)
      await waitFor('the window at its new place', async () => (await placeOf(context, firstTab(context))).left === expected.left)
      // The system can correct a place.
      expected = await placeOf(context, firstTab(context))
    }
    for (let start = 0; start < 3; start++) {
      await openWindow(all)
      const context = engine.context(profileId)
      if (start > 0) assert.deepEqual(await placeOf(context, firstTab(context)), expected, `start ${start}`)
      if (start === 0 && !isMovedLater) await move()
      for (let n = 0; n < 2; n++) await agent.openTab('work', `${site.url}/`)
      if (isMovedLater) {
        // The window has to stay on a screen that is 1,024 wide. The browser puts one that reaches past the screen
        // back at its next start.
        expected = { left: 150 + 10 * start, top: 60 + 10 * start, width: 800, height: 600 }
        await move()
      }
      await engine.ok({ type: 'profile.close', profileId })
    }
    await openWindow(all)
    const context = engine.context(profileId)
    assert.deepEqual(await placeOf(context, firstTab(context)), expected, 'the last start')
  })
}

test('a tab of an agent that does not close holds the close of the profile for a short time only', async (t) => {
  const all = await setupCaptures(t)
  const { engine, agent, site, profileId, tmpDir, newest } = all
  await openWindow(all)
  await agent.openTab('work', `${site.url}/`)
  newest().close = () => new Promise(() => {})
  onCleanup(t, () => setLogLevel('info'))
  setLogLevel('debug')
  const log = captureLog(t)
  const started = Date.now()
  await engine.ok({ type: 'profile.close', profileId })
  assert.ok(Date.now() - started < 4_000, `${Date.now() - started} ms`)
  assert.match(log(), / debug the tabs of agents did not close before the browser\n/)
  assert.deepEqual(browsersIn(join(tmpDir, '..')), [])
})

for (const [what, hasOwn, isShown] of [
  ['the newest tab of the user and not a newer one of an agent', true, true],
  ['the newest tab of an agent when no tab of the user can be shown', true, false],
  ['the newest tab of an agent when the user has none', false, true],
] as const) {
  test(`Open Browser shows ${what}`, async (t) => {
    const all = await setupCaptures(t)
    const { engine, agent, site, profileId } = all
    await openWindow(all)
    const context = engine.context(profileId)
    const own = `${site.url}/?own`
    if (hasOwn) {
      const browser = await context.browser()?.newBrowserCDPSession()
      await Promise.all([context.waitForEvent('page'), browser?.send('Target.createTarget', { url: own, newWindow: true })])
    }
    for (let n = 0; n < 2; n++) await agent.openTab('work', `${site.url}/?n=${n}`)
    if (!hasOwn) await firstTab(context).close()
    // Each tab is alone in its window, so every page says that it is visible. The call itself tells them apart.
    const shown: string[] = []
    for (const page of context.pages()) {
      const show = page.bringToFront.bind(page)
      const canShow = isShown || page.url().includes('?n=')
      page.bringToFront = () => {
        shown.push(page.url())
        return canShow ? show() : Promise.reject(new Error('refused'))
      }
    }
    await openWindow(all)
    const ofAgent = `${site.url}/?n=1`
    assert.deepEqual(shown, !hasOwn ? [ofAgent] : isShown ? [own] : [own, 'about:blank', ofAgent])
  })
}

test('a profile without a window makes its tabs the plain way', async (t) => {
  const { engine, agent, site, profileId, tmpDir } = await setupCaptures(t)
  await engine.ok({ type: 'profiles.update', profileId, headless: true })
  // The warning comes once for a process, so it could only be seen at the first tab.
  const log = captureLog(t)
  await agent.openTab('work', `${site.url}/`)
  const [line = ''] = browsersIn(join(tmpDir, '..'))
  assert.ok(line !== '' && !line.includes(NO_FIRST_WINDOW), line)
  const plain = plainTabs(engine.context(profileId))
  await agent.openTab('work', `${site.url}/`)
  assert.equal(plain(), 1)
  assert.doesNotMatch(log(), NOT_IN_BACKGROUND)
})

test('there is no warning about the tab when the plain way fails too and the first error stays', async (t) => {
  await onBrowserCall(t, (method, send) => (method === 'Target.createTarget' ? Promise.reject(new Error('refused')) : send()))
  const all = await setupCaptures(t)
  const { engine, agent, site, profileId } = all
  await openWindow(all)
  // What the library answers for a browser that is on its way out.
  engine.context(profileId).newPage = () => Promise.reject(new Error('closed'))
  const log = captureLog(t)
  const { status } = await agent.call('POST', '/profiles/work/tabs', { body: { url: `${site.url}/` } })
  assert.ok(status >= 500, String(status))
  const [session] = engine.driver.sessions.values()
  assert.ok(session)
  await assert.rejects(session.openTab(), /^Error: refused$/)
  assert.doesNotMatch(log(), NOT_IN_BACKGROUND)
})

// The warning comes once for a process. So the tests that must not see it stand before this one.
test('a tab opens the plain way when the browser refuses one in the background, with one warning', async (t) => {
  let refused = 0
  await onBrowserCall(t, (method, send) => {
    if (method !== 'Target.createTarget') return send()
    refused++
    return Promise.reject(new Error('refused'))
  })
  const all = await setupCaptures(t)
  const { engine, agent, site, profileId } = all
  await openWindow(all)
  const context = engine.context(profileId)
  const plain = plainTabs(context)
  const log = captureLog(t)
  for (let n = 0; n < 2; n++) await agent.openTab('work', `${site.url}/?n=${n}`)
  assert.deepEqual([refused, plain()], [2, 2])
  assert.deepEqual(context.pages().map((page) => page.url()), ['about:blank', `${site.url}/?n=0`, `${site.url}/?n=1`])
  assert.equal(log().match(NOT_IN_BACKGROUND)?.length, 1, log())
})

const skip =
  process.platform !== 'darwin'
    ? 'reads which app is in front, which only macOS says this way'
    : process.env.TABGANGER_TEST_FOCUS !== '1' && 'moves the focus of this computer, set TABGANGER_TEST_FOCUS=1 to run it'

/** What macOS says about the app that has the keyboard. */
function inFront(): string {
  const front = execFileSync('lsappinfo', ['front'], { encoding: 'utf8' }).trim()
  return execFileSync('lsappinfo', ['info', '-only', 'name', front], { encoding: 'utf8' }).trim()
}

test('the work of an agent leaves the app of the user in front', { skip }, async (t) => {
  const all = await setupCaptures(t)
  const { engine, agent, site, profileId } = all
  execFileSync('open', ['-a', 'Finder'])
  await waitFor('Finder in front', () => inFront().includes('"Finder"'))
  const stillThere = async (step: string): Promise<void> => {
    // A window that comes to the front does it a moment after the call.
    for (let n = 0; n < 10; n++) {
      assert.match(inFront(), /"Finder"/, step)
      await sleep(100)
    }
  }
  await agent.openTab('work', `${site.url}/`)
  await stillThere('the first tab, which starts the browser')
  const { id } = await agent.openTab('work', `${site.url}/long?n=6`)
  await stillThere('a second tab')
  const content = await agent.call('GET', `/tabs/${id}/content`)
  assert.match((content.body as PageContent).text, /Section 0/)
  await stillThere('the content')
  const click = await agent.call('POST', `/tabs/${id}/actions`, { body: { actions: [{ type: 'click', selector: '.screen' }] } })
  assert.equal(click.status, 200, JSON.stringify(click.body))
  await stillThere('a click')
  await agent.capture(`/tabs/${id}/capture`, { format: 'png' })
  await stillThere('a capture')
  await firstTab(engine.context(profileId)).close()
  for (const tab of await agent.tabs('work')) assert.equal((await agent.call('DELETE', `/tabs/${tab.id}`)).status, 204)
  await stillThere('the close of the last tab')
  await openWindow(all)
  await waitFor('the browser in front', () => /Chrom/.test(inFront()))
})
