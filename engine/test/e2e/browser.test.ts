import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { given, PRIVATE_TEXT, SLOW_FILE, startSite } from '../site/server.ts'
import { onCleanup, setEnvironment, tempDir } from '../helpers/cleanup.ts'
import { EngineProcess } from '../helpers/engine-process.ts'
import { BROWSERS_DIR, SANDBOX } from '../helpers/environment.ts'
import { startLiveEngine } from '../helpers/in-process.ts'
import { loadLibrary } from '../helpers/library.ts'
import { captureLog } from '../helpers/log.ts'
import type { Page } from '../helpers/user.ts'
import { firstTab } from '../helpers/user.ts'
import { browsersIn, isAlive, processesWith, waitFor } from '../helpers/wait.ts'

/** Every file below the folder that contains the text. */
function filesWith(folder: string, text: string): string[] {
  if (!existsSync(folder)) return []
  return readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((file) => readFileSync(file).includes(text))
}

/** What the log says about a browser that the engine did not close. */
const ENDED = 'the browser of a profile ended and the engine had not closed it'
/** What the log says about a browser that gets the signal to end. */
const SIGNALLED = 'the browser did not end when it was asked and gets the signal to end'

/**
 * Lets a browser go on after its last tab on every system. A browser with a window that the engine starts does so by
 * itself, because it starts without its first window. The switch makes sure of it.
 */
async function keepWithoutWindow(t: TestContext): Promise<void> {
  const { chromium } = await loadLibrary()
  const launch = chromium.launchPersistentContext.bind(chromium)
  t.mock.method(chromium, 'launchPersistentContext', (folder: string, options: Parameters<typeof launch>[1] = {}) =>
    launch(folder, { ...options, args: [...(options.args ?? []), '--keep-alive-for-test'] }),
  )
}

/**
 * An engine whose browser starts with its first window, as with a library that can not make the first tab. On Linux
 * such a browser ends by itself with its last tab. On macOS every browser goes on.
 */
const startEnding = (t: TestContext, dataDir: string, config: Parameters<typeof startLiveEngine>[2] = {}): ReturnType<typeof startLiveEngine> =>
  startLiveEngine(t, dataDir, config, BROWSERS_DIR, { startQuietly: () => false })

test('two opens at once give one browser, and the state has its process id', async (t) => {
  const dataDir = tempDir(t)
  const engine = await startLiveEngine(t, dataDir)
  const profileId = await engine.create('work')
  await Promise.all([
    engine.ok({ type: 'profile.open', profileId }),
    engine.ok({ type: 'profile.open', profileId }),
  ])
  const browsers = browsersIn(dataDir)
  assert.equal(browsers.length, 1)
  assert.equal(engine.driver.launches, 1)
  assert.equal(engine.context(profileId).pages().length, 1)
  assert.equal(engine.profile(profileId)?.pid, Number.parseInt(browsers[0] ?? '', 10))
})

test('a delete during a launch leaves no folder and no process', async (t) => {
  const dataDir = tempDir(t)
  const engine = await startLiveEngine(t, dataDir)
  const profileId = await engine.create('work')
  const folder = join(dataDir, 'profiles', profileId)
  const opening = engine.fails({ type: 'profile.open', profileId }, 'profile_not_found')
  await waitFor('the browser process', () => browsersIn(folder).length > 0)
  await Promise.all([opening, engine.ok({ type: 'profiles.delete', profileId })])
  assert.deepEqual(processesWith(folder), [])
  assert.equal(existsSync(folder), false)
  // A browser that was still starting would create its folder again.
  await sleep(500)
  assert.equal(existsSync(folder), false)
})

const skipOnMac = process.platform === 'darwin' && 'a browser on macOS goes on after its last tab'

test('a browser that starts with its first window ends by itself with its last tab', { skip: skipOnMac }, async (t) => {
  const engine = await startEnding(t, tempDir(t))
  const profileId = await engine.create('work')
  await engine.ok({ type: 'profile.open', profileId })
  const log = captureLog(t)
  await firstTab(engine.context(profileId)).close()
  await waitFor('the profile to stop', () => engine.profile(profileId)?.status === 'stopped')
  // The engine says this only when it did not close the browser.
  assert.ok(log().includes(ENDED), log())
})

test('after the last tab is closed the profile opens again', async (t) => {
  const engine = await startEnding(t, tempDir(t))
  const profileId = await engine.create('work')
  await engine.ok({ type: 'profile.open', profileId })
  const { pid } = engine.profile(profileId) ?? {}
  assert.ok(pid)

  // At once, while the browser is still going down.
  await firstTab(engine.context(profileId)).close()
  await engine.ok({ type: 'profile.open', profileId })
  assert.equal(engine.profile(profileId)?.status, 'running')
  await firstTab(engine.context(profileId)).goto('about:blank')

  // And after it has ended.
  await firstTab(engine.context(profileId)).close()
  await waitFor('the profile to stop', () => engine.profile(profileId)?.status === 'stopped')
  await engine.ok({ type: 'profile.open', profileId })
  await firstTab(engine.context(profileId)).goto('about:blank')
})

test('a browser that goes on without a window is closed after its last tab', async (t) => {
  const engine = await startLiveEngine(t, tempDir(t))
  await keepWithoutWindow(t)
  const profileId = await engine.create('work')
  await engine.ok({ type: 'profile.open', profileId })
  const { pid } = engine.profile(profileId) ?? {}
  assert.ok(pid)

  // A tab that comes in time keeps the browser.
  await firstTab(engine.context(profileId)).close()
  await engine.ok({ type: 'profile.open', profileId })
  await sleep(1_500)
  assert.deepEqual([engine.profile(profileId)?.status, engine.profile(profileId)?.pid, engine.driver.launches], ['running', pid, 1])

  await firstTab(engine.context(profileId)).close()
  await waitFor('the profile to stop', () => engine.profile(profileId)?.status === 'stopped')
  assert.equal(isAlive(pid), false)

  // At any moment of the end the profile opens, in the old browser or in a new one. The engine closes the old one
  // 1.5 seconds after its last tab.
  const started: number[] = []
  for (const ms of [300, 1_300, 1_450, 1_480, 1_500, 1_520, 1_550, 1_600, 1_700]) {
    await engine.ok({ type: 'profile.open', profileId })
    await firstTab(engine.context(profileId)).close()
    await sleep(ms)
    const before = engine.driver.launches
    await engine.ok({ type: 'profile.open', profileId })
    started.push(engine.driver.launches - before)
    await sleep(700)
    assert.equal(engine.profile(profileId)?.status, 'running', `${ms} ms`)
    await firstTab(engine.context(profileId)).goto('about:blank')
  }
  assert.deepEqual([started.at(0), started.at(-1)], [0, 1], started.join())
})

for (const keeps of [false, true]) {
  const how = keeps ? 'in a browser that goes on without a window' : 'in a browser that ends with its last tab'
  // Longer than the click, the close and the look after it take together, also on a slow computer.
  const slow = '/slow?ms=8000'

  for (const [what, body] of [
    ['a link with an opener', `<a id="open" href="${slow}" target="_blank" rel="opener">Open</a>`],
    ['a link without an opener', `<a id="open" href="${slow}" target="_blank" rel="noopener">Open</a>`],
    ['a page that closes itself', `<button id="open" onclick="window.open('${slow}'); window.close()">Open</button>`],
  ] as const) {
    test(`a tab that waits for its first answer keeps the browser: ${what}, ${how}`, async (t) => {
      const site = await startSite()
      onCleanup(t, () => site.close())
      const engine = await (keeps ? startLiveEngine : startEnding)(t, tempDir(t))
      if (keeps) await keepWithoutWindow(t)
      const profileId = await engine.create('work')
      await engine.ok({ type: 'profile.open', profileId })
      const { pid } = engine.profile(profileId) ?? {}
      assert.ok(pid)
      const context = engine.context(profileId)
      const page = firstTab(context)
      // With one entry in its history a page may close itself.
      await page.evaluate(`location.replace(${JSON.stringify(site.url + given(body))})`)
      await page.waitForSelector('#open')
      // The page can be gone before the click has its answer.
      await page.click('#open').catch(() => {})
      if (what === 'a page that closes itself') await waitFor('the page to close', () => page.isClosed())
      else {
        // The browser has the new tab before it asks for its page.
        await waitFor('the new tab to ask for its page', () => site.asked.includes('/slow'))
        await page.close()
      }
      assert.equal(context.pages().length, 0)
      await sleep(1_500)
      assert.equal(isAlive(pid), true)
      assert.equal(engine.profile(profileId)?.status, 'running')
      const late = await waitFor('the slow page', () => context.pages()[0])
      await waitFor('its title', async () => (await late.title()) === 'Slow')

      await late.close()
      await waitFor('the profile to stop', () => engine.profile(profileId)?.status === 'stopped', 5_000)
      assert.equal(isAlive(pid), false)
    })
  }

  test(`a download that still runs when the last tab closes is saved, ${how}`, async (t) => {
    const site = await startSite()
    onCleanup(t, () => site.close())
    const dataDir = tempDir(t)
    const downloadsDir = join(dataDir, 'my-downloads')
    const engine = await (keeps ? startLiveEngine : startEnding)(t, dataDir, { downloadsDir })
    if (keeps) await keepWithoutWindow(t)
    const profileId = await engine.create('work')
    await engine.ok({ type: 'profile.open', profileId })
    const { pid } = engine.profile(profileId) ?? {}
    assert.ok(pid)
    const page = firstTab(engine.context(profileId))
    await page.goto(site.url + given('<a href="/files/slow.bin">Get</a>'))
    await page.click('a')
    await sleep(400)
    await page.close()
    const file = join(downloadsDir, 'slow.bin')
    await waitFor('the file', () => existsSync(file) && readFileSync(file).length === SLOW_FILE.length, 8_000)
    assert.deepEqual(readFileSync(file), SLOW_FILE)
    await waitFor('the profile to stop', () => engine.profile(profileId)?.status === 'stopped', 5_000)
    assert.equal(isAlive(pid), false)
  })
}

test('a private window of the user keeps the browser while its page loads', async (t) => {
  const site = await startSite()
  onCleanup(t, () => site.close())
  const engine = await startLiveEngine(t, tempDir(t))
  await keepWithoutWindow(t)
  const profileId = await engine.create('work')
  await engine.ok({ type: 'profile.open', profileId })
  const context = engine.context(profileId)
  const browser = await context.browser()?.newBrowserCDPSession()
  assert.ok(browser)
  const { browserContextId } = await browser.send('Target.createBrowserContext')
  const { targetId } = await browser.send('Target.createTarget', { url: `${site.url}/slow?ms=8000`, browserContextId })
  await firstTab(context).close()
  assert.equal(context.pages().length, 0)
  // Clearly longer than the 1.5 seconds after which the engine closes a browser without a tab.
  await sleep(2_500)
  assert.equal(engine.profile(profileId)?.status, 'running')
  // It never got its first answer. The browser is closed all the same.
  await browser.send('Target.closeTarget', { targetId })
  assert.equal(context.pages().length, 0)
  await waitFor('the profile to stop', () => engine.profile(profileId)?.status === 'stopped', 5_000)
})

test('a browser that is killed from outside leaves the profile stopped', async (t) => {
  const root = tempDir(t)
  const dataDir = join(root, 'data')
  // A killed browser can't remove its own temporary files. Here they go with the test's folder.
  const tmp = join(root, 't')
  mkdirSync(tmp)
  setEnvironment(t, { TMPDIR: tmp })
  const engine = await startLiveEngine(t, dataDir)
  const profileId = await engine.create('work')
  await engine.ok({ type: 'profile.open', profileId })
  const { pid } = engine.profile(profileId) ?? {}
  assert.ok(pid)
  const log = captureLog(t)
  process.kill(pid, 'SIGKILL')
  await waitFor('the profile to stop', () => engine.profile(profileId)?.status === 'stopped')
  assert.equal(isAlive(pid), false)
  const lines = log().split('\n').filter((line) => line.includes(ENDED))
  assert.equal(lines.length, 1, log())
  assert.ok(lines[0]?.endsWith(` info ${ENDED} profileId=${profileId} pid=${pid}`), lines[0])
})

test('a browser that the engine closes is not logged as one that ended by itself', async (t) => {
  const engine = await startLiveEngine(t, tempDir(t))
  await keepWithoutWindow(t)
  const profileId = await engine.create('work')
  const log = captureLog(t)
  await engine.ok({ type: 'profile.open', profileId })
  await engine.ok({ type: 'profile.close', profileId })
  // Without its last tab it goes on, so the session closes it.
  await engine.ok({ type: 'profile.open', profileId })
  await firstTab(engine.context(profileId)).close()
  await waitFor('the profile to stop', () => engine.profile(profileId)?.status === 'stopped', 5_000)
  assert.ok(!log().includes(ENDED), log())
  // A browser that ends when it is asked gets no signal.
  assert.ok(!log().includes(SIGNALLED), log())
})

test('a browser that does not end when it is asked ends by a signal and keeps what it had', {
  skip: process.platform === 'win32' && 'a signal on Windows ends a process at once, so the engine sends none there',
}, async (t) => {
  const site = await startSite()
  onCleanup(t, () => site.close())
  const root = tempDir(t)
  const dataDir = join(root, 'data')
  // A browser that ends by the signal leaves its own temporary files. Here they go with the test's folder.
  const tmp = join(root, 't')
  mkdirSync(tmp)
  setEnvironment(t, { TMPDIR: tmp })
  const engine = await startLiveEngine(t, dataDir)
  const profileId = await engine.create('work')
  await engine.ok({ type: 'profile.open', profileId })
  const { pid } = engine.profile(profileId) ?? {}
  const context = engine.context(profileId)
  const page = firstTab(context)
  await page.goto(`${site.url}/`)
  const log = captureLog(t)
  context.close = () => new Promise(() => {})
  await context.addCookies([{ name: 'fresh', value: 'kept', url: site.url, expires: Math.floor(Date.now() / 1_000) + 3_600 }])
  await page.evaluate(`localStorage.setItem('fresh', 'kept')`)

  const started = Date.now()
  await engine.ok({ type: 'profile.close', profileId })
  const took = Date.now() - started
  assert.ok(took > 2_500 && took < 7_000, `${took} ms`)
  const lines = log().split('\n').filter((line) => line.includes(SIGNALLED))
  assert.equal(lines.length, 1, log())
  assert.ok(lines[0]?.endsWith(` warn ${SIGNALLED} pid=${pid}`), lines[0])
  assert.ok(!log().includes('is killed'), log())
  assert.deepEqual(processesWith(join(dataDir, 'profiles', profileId)), [])

  await engine.ok({ type: 'profile.open', profileId })
  const next = engine.context(profileId)
  // A tab that is restored can come a moment after the start.
  await sleep(1_000)
  assert.deepEqual(next.pages().map((tab) => tab.url()), ['about:blank'])
  const cookies = await next.cookies(site.url)
  assert.deepEqual(cookies.map(({ name, value }) => [name, value]), [['fresh', 'kept']])
  await firstTab(next).goto(`${site.url}/`)
  assert.equal(await firstTab(next).evaluate(`localStorage.getItem('fresh')`), 'kept')
})

test('a dialog in a tab of the user waits for the user', async (t) => {
  const site = await startSite()
  onCleanup(t, () => site.close())
  const engine = await startLiveEngine(t, tempDir(t))
  const profileId = await engine.create('work')
  await engine.ok({ type: 'profile.open', profileId })
  const context = engine.context(profileId)
  for (const page of [firstTab(context), await context.newPage()]) {
    await page.goto(`${site.url}/dialog`)
    // Watched over the debugging protocol. A dialog listener of the test's own would keep the
    // dialog open by itself and hide a missing one in the engine.
    const protocol = await context.newCDPSession(page)
    await protocol.send('Page.enable')
    const shown = new Promise((resolve) => protocol.once('Page.javascriptDialogOpening', resolve))
    let closed = false
    protocol.once('Page.javascriptDialogClosed', () => (closed = true))
    const click = page.click('#delete')
    await shown
    await sleep(1_500)
    assert.equal(closed, false)
    await protocol.send('Page.handleJavaScriptDialog', { accept: true })
    await click
    assert.equal(await page.innerText('#answer'), 'true')
  }
})

test('downloads of the user land in the downloads folder under their name', async (t) => {
  const site = await startSite()
  onCleanup(t, () => site.close())
  const dataDir = tempDir(t)
  const downloadsDir = join(dataDir, 'my-downloads')
  const engine = await startLiveEngine(t, dataDir, { downloadsDir })
  const profileId = await engine.create('work')
  await engine.ok({ type: 'profile.open', profileId })
  const page = firstTab(engine.context(profileId))
  await page.goto(`${site.url}/download`)
  for (const name of ['report.txt', 'report (1).txt']) {
    const file = join(downloadsDir, name)
    await page.click('a')
    await waitFor(name, () => existsSync(file) && readFileSync(file, 'utf8') === 'report\n')
  }
  assert.deepEqual(readdirSync(downloadsDir).sort(), ['report (1).txt', 'report.txt'])
  assert.equal(filesWith(join(dataDir, 'tmp'), 'report\n').length, 2)
  await engine.ok({ type: 'profile.close', profileId })
  assert.deepEqual(readdirSync(join(dataDir, 'tmp')), [])
})

test('after a crash of the engine no second copy of a download is left', async (t) => {
  const site = await startSite()
  onCleanup(t, () => site.close())
  const root = tempDir(t)
  const dataDir = join(root, 'data')
  const downloadsDir = join(root, 'downloads')
  const tmp = join(root, 't')
  mkdirSync(tmp)
  const engine = new EngineProcess(t, {
    script: join(import.meta.dirname, '../helpers/visiting-engine.ts'),
    args: [
      ...['--standalone', '--data-dir', dataDir, '--downloads-dir', downloadsDir, '--browsers-dir', BROWSERS_DIR],
      ...(SANDBOX ? [] : ['--no-browser-sandbox']),
    ],
    env: { TMPDIR: tmp, TEST_VISIT_URL: `${site.url}/download`, TEST_CLICK: 'a' },
  })
  await engine.state()
  engine.send({ type: 'profile.open', id: '2', profileId: await engine.create('work') })
  await waitFor('the download', () => filesWith(downloadsDir, 'report\n').length === 1)
  engine.child.kill('SIGKILL')
  await engine.exited
  const left = (): string[] => processesWith(`${dataDir}/profiles`)
  // Nobody tells the browser to end. It finds out by itself that the engine is gone and closes all its processes.
  await waitFor('the browser to end', () => left().length === 0, 60_000).catch((error: Error) => {
    throw new Error(`${error.message}, still there: ${left().map((line) => line.slice(0, 300)).join(' | ')}`, { cause: error })
  })
  assert.deepEqual(filesWith(tmp, 'report\n'), [])
  assert.equal(filesWith(join(dataDir, 'tmp'), 'report\n').length, 1)

  await startLiveEngine(t, dataDir)
  for (const folder of [join(dataDir, 'tmp'), tmp]) assert.deepEqual(filesWith(folder, 'report\n'), [])
  assert.equal(filesWith(downloadsDir, 'report\n').length, 1)
})

test('a deleted profile leaves nothing of its pages behind', async (t) => {
  const site = await startSite()
  onCleanup(t, () => site.close())
  const root = tempDir(t)
  // The place where Chromium moves the caches of a profile out of its folder. On macOS that place
  // can't be changed for a test, so there this test shows less.
  const config = join(root, 'config')
  const cache = join(root, 'cache')
  setEnvironment(t, { XDG_CONFIG_HOME: config, XDG_CACHE_HOME: cache })
  const engine = await startLiveEngine(t, join(config, 'Tabganger'))
  const profileId = await engine.create('work')
  await engine.ok({ type: 'profile.open', profileId })
  // The browser keeps compiled code from the third visit on.
  for (let n = 0; n < 4; n++) {
    await firstTab(engine.context(profileId)).goto(`${site.url}/private?n=${n}`)
    await sleep(300)
  }
  await engine.ok({ type: 'profile.close', profileId })
  const kept = filesWith(root, PRIVATE_TEXT)
  const inProfile = join(config, 'Tabganger', 'profiles', profileId, 'cache')
  for (const kind of ['Cache', 'Code Cache']) {
    assert.ok(kept.some((file) => file.startsWith(join(inProfile, 'Default', kind))), `${kind}: ${kept.join(' ')}`)
  }
  assert.deepEqual(filesWith(cache, PRIVATE_TEXT), [])

  await engine.ok({ type: 'profiles.delete', profileId })
  assert.deepEqual(filesWith(root, PRIVATE_TEXT), [])
  const names = existsSync(cache) ? readdirSync(cache, { recursive: true, encoding: 'utf8' }) : []
  assert.deepEqual(names.filter((name) => name.includes(profileId)), [])
})

test('a crashed tab does not stop Open Browser', async (t) => {
  const engine = await startLiveEngine(t, tempDir(t))
  const profileId = await engine.create('work')
  await engine.ok({ type: 'profile.open', profileId })
  const context = engine.context(profileId)
  const crash = async (page: Page): Promise<void> => {
    const crashed = new Promise((resolve) => page.once('crash', resolve))
    void page.goto('chrome://crash').catch(() => {})
    await crashed
  }
  await crash(await context.newPage())
  const started = Date.now()
  await engine.ok({ type: 'profile.open', profileId })
  assert.ok(Date.now() - started < 3_000)
  assert.equal(context.pages().length, 2)

  // With no other tab left there is a new one, which is brought to the front.
  await crash(firstTab(context))
  const shown: Page[] = []
  context.on('page', (page) => {
    const show = page.bringToFront.bind(page)
    page.bringToFront = () => {
      shown.push(page)
      return show()
    }
  })
  await engine.ok({ type: 'profile.open', profileId })
  assert.equal(context.pages().length, 3)
  assert.deepEqual(shown.map((page) => context.pages().indexOf(page)), [2])
  assert.equal(engine.driver.launches, 1)
})

test('the browser process is found in a folder with a letter outside ASCII', async (t) => {
  const root = tempDir(t)
  mkdirSync(join(root, 't'))
  const engine = new EngineProcess(t, {
    overrides: { sandbox: SANDBOX, browsersDir: BROWSERS_DIR },
    env: { LC_ALL: 'C', TMPDIR: join(root, 't') },
  })
  await engine.configure(join(root, 'Zo\u00eb'))
  assert.ok((await engine.command({ type: 'profile.open', id: '2', profileId: await engine.create('work') })).ok)
  const { profiles } = await engine.state((state) => state.profiles[0]?.status === 'running')
  assert.ok(profiles[0]?.pid && isAlive(profiles[0].pid))
  engine.child.stdin.end()
  assert.deepEqual(await engine.exited, { code: 0, signal: null })
})
