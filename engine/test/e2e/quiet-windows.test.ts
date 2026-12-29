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
import { SECTION } from '../site/server.ts'
import type { CaptureSetup } from '../helpers/capture.ts'
import { checkLongPage, measureColours, setupCaptures, windowOf } from '../helpers/capture.ts'
import { onCleanup, tempDir } from '../helpers/cleanup.ts'
import { BROWSERS_DIR, SANDBOX } from '../helpers/environment.ts'
import { loadLibrary } from '../helpers/library.ts'
import { captureLog } from '../helpers/log.ts'
import { decodePng } from '../helpers/png.ts'
import type { Page } from '../helpers/user.ts'
import { firstTab, windowIdOf } from '../helpers/user.ts'
import { browsersIn, waitFor } from '../helpers/wait.ts'

const NO_FIRST_WINDOW = ' --no-startup-window'
const NOT_IN_BACKGROUND = / warn a new tab was not made in the background, it comes to the front /g

const openWindow = ({ engine, profileId }: CaptureSetup): Promise<unknown> => engine.ok({ type: 'profile.open', profileId })

/** What a driver needs to start a browser with a window. */
function launchOptions(t: TestContext): LaunchOptions {
  return { userDataDir: tempDir(t), downloadsDir: tempDir(t), sandbox: SANDBOX, keychain: 'mock', headless: false }
}

type Send = (method: string, params?: object) => Promise<unknown>

/** Puts the hook between the engine and every connection to a browser itself that is made from here on. */
async function onBrowserCall(t: TestContext, hook: (method: string, send: () => Promise<unknown>, session: CDPSession) => Promise<unknown>): Promise<void> {
  const { chromium } = await loadLibrary()
  const launch = chromium.launchPersistentContext.bind(chromium)
  t.mock.method(chromium, 'launchPersistentContext', async (...args: Parameters<typeof launch>) => {
    const context = await launch(...args)
    const browser = context.browser()
    assert.ok(browser)
    const connect = browser.newBrowserCDPSession.bind(browser)
    browser.newBrowserCDPSession = async () => {
      const session = await connect()
      const send = session.send.bind(session) as Send
      return Object.assign(session, { send: (method: string, params?: object) => hook(method, () => send(method, params), session) })
    }
    return context
  })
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
    await popup.waitForURL(`${site.url}/?popup=${n}`)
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
  await assert.rejects(driver.launch(options), { name: 'LaunchError', reason: 'unknown' })
  assert.ok(Date.now() - started < 10_000, `${Date.now() - started} ms`)
  assert.equal(refused, 1)
  assert.deepEqual(browsersIn(options.userDataDir), [])
})

test('a browser that ends while an agent opens a tab gives an error and no warning about the tab', async (t) => {
  await onBrowserCall(t, async (method, send, session) => {
    if (method !== 'Target.createTarget') return send()
    // The user quits the browser at this moment.
    await session.send('Browser.close').catch(() => {})
    throw new Error('refused')
  })
  const all = await setupCaptures(t)
  const { engine, agent, site, profileId } = all
  await openWindow(all)
  const plain = plainTabs(engine.context(profileId))
  const log = captureLog(t)
  const { status } = await agent.call('POST', '/profiles/work/tabs', { body: { url: `${site.url}/` } })
  assert.ok(status >= 500, String(status))
  // The browser can still take a question for a moment after it was told to quit, so the plain way may be tried.
  assert.ok(plain() <= 1, String(plain()))
  assert.doesNotMatch(log(), NOT_IN_BACKGROUND)
})

test('a profile without a window makes its tabs the plain way', async (t) => {
  const { engine, agent, site, profileId, tmpDir } = await setupCaptures(t)
  await engine.ok({ type: 'profiles.update', profileId, headless: true })
  await agent.openTab('work', `${site.url}/`)
  const [line = ''] = browsersIn(join(tmpDir, '..'))
  assert.ok(line !== '' && !line.includes(NO_FIRST_WINDOW), line)
  const plain = plainTabs(engine.context(profileId))
  const log = captureLog(t)
  await agent.openTab('work', `${site.url}/`)
  assert.equal(plain(), 1)
  assert.doesNotMatch(log(), NOT_IN_BACKGROUND)
})

test('there is no warning about the tab when the plain way fails too', async (t) => {
  await onBrowserCall(t, (method, send) => (method === 'Target.createTarget' ? Promise.reject(new Error('refused')) : send()))
  const all = await setupCaptures(t)
  const { engine, agent, site, profileId } = all
  await openWindow(all)
  // What the library answers for a browser that is on its way out.
  engine.context(profileId).newPage = () => Promise.reject(new Error('closed'))
  const log = captureLog(t)
  const { status } = await agent.call('POST', '/profiles/work/tabs', { body: { url: `${site.url}/` } })
  assert.ok(status >= 500, String(status))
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
  const { agent, site } = all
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
  await openWindow(all)
  await waitFor('the browser in front', () => /Chrom/.test(inFront()))
})
