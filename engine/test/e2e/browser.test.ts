import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { delimiter, join, relative } from 'node:path'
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
import { assertNoneLeft, browsersIn, isAlive, processesWith, waitFor } from '../helpers/wait.ts'

/** Every file below the folder that contains the text. */
function filesWith(folder: string, text: string): string[] {
  if (!existsSync(folder)) return []
  return readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((file) => readFileSync(file).includes(text))
}

/**
 * For a check of what a browser kept that fails: the files of the profile that held the name `fresh` before the next
 * start. With the file of the cookies among them the new browser did not read it. Without it the old one did not write it.
 */
function writtenIn(folder: string): string {
  const files = filesWith(folder, 'fresh').map((file) => relative(folder, file))
  return `files of the profile with the name before this start: ${files.join(', ') || 'none'}`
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
  await assertNoneLeft(folder)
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
  await firstTab(engine.context(profileId)).goto(`${site.url}/`)
  const watched: Watched = { engine, dataDir, profileId, siteUrl: site.url, processes: () => processesWith(join(dataDir, 'profiles', profileId)) }
  await keepWritten(watched)
  const { pid } = engine.profile(profileId) ?? {}
  assert.ok(pid)
  const log = captureLog(t)
  engine.context(profileId).close = () => new Promise(() => {})
  const sent = recordSignals(t, pid)

  const started = Date.now()
  await engine.ok({ type: 'profile.close', profileId })
  const took = Date.now() - started
  assert.ok(took > 2_500 && took < 7_000, `${took} ms`)
  const lines = log().split('\n').filter((line) => line.includes(SIGNALLED))
  assert.equal(lines.length, 1, log())
  assert.ok(lines[0]?.endsWith(` warn ${SIGNALLED} pid=${pid}`), lines[0])
  assert.ok(!log().includes('is killed'), log())
  assertEndedBySignal(watched)
  await waitFor('every process of the profile to end', () => watched.processes().length === 0, 5_000)
  const seen = JSON.stringify(sent)
  // A helper process that gets the signal too ends before the browser has written what it holds.
  assert.deepEqual(sent.filter(({ signal }) => signal === 'SIGTERM').map((call) => call.pid), [pid], seen)
  // A negative id stands for a whole process group.
  assert.ok(sent.every((call) => call.pid > 0), seen)
  // Helper processes that are left may be ended once the browser is gone.
  assert.deepEqual(sent.filter(({ whileAlive }) => whileAlive), [{ pid, signal: 'SIGTERM', whileAlive: true }], seen)
  const written = writtenIn(join(dataDir, 'profiles', profileId))

  await engine.ok({ type: 'profile.open', profileId })
  const next = engine.context(profileId)
  // A tab that is restored can come a moment after the start.
  await sleep(1_000)
  assert.deepEqual(next.pages().map((tab) => tab.url()), ['about:blank'])
  const cookies = await next.cookies(site.url)
  assert.deepEqual(cookies.map(({ name, value }) => [name, value]), [['fresh', 'kept']], written)
  await firstTab(next).goto(`${site.url}/`)
  assert.equal(await firstTab(next).evaluate(`localStorage.getItem('fresh')`), 'kept')
})

interface Sent {
  pid: number
  signal: string | number
  /** Whether the browser was still there when the signal was sent. */
  whileAlive: boolean
}

/**
 * Records every signal that this process sends with `process.kill` from now on, without the question whether one
 * process is there (signal 0).
 */
function recordSignals(t: TestContext, browser: number): Sent[] {
  const sent: Sent[] = []
  const kill = process.kill.bind(process)
  t.mock.method(process, 'kill', (pid: number, signal: string | number = 'SIGTERM') => {
    if (signal !== 0 || pid < 0) sent.push({ pid, signal, whileAlive: isAlive(browser) })
    return kill(pid, signal)
  })
  return sent
}

/** What the log says about helper processes that were left after their browser. */
const LEFT = 'processes of a browser that were left after its end are ended'
/** What the log says when no process with a type in the group of a browser names its folder. */
const UNKNOWN = 'processes in the group of a browser that has ended are left because none of them names its folder'
/** What the log says about a process list that can not be read. */
const NOT_READ = 'the process list was not read'
const NO_SIGNAL = process.platform === 'win32' && 'a signal on Windows ends a process at once, so the engine sends none there'

interface Watched {
  engine: Awaited<ReturnType<typeof startLiveEngine>>
  dataDir: string
  profileId: string
  siteUrl: string
  /** Lines of ps for the processes of the profile. */
  processes: () => string[]
}

/** A profile with a window and two tabs on the test site. */
async function openTwoTabs(t: TestContext): Promise<Watched> {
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
  const context = engine.context(profileId)
  for (const page of [firstTab(context), await context.newPage()]) await page.goto(`${site.url}/`)
  return { engine, dataDir, profileId, siteUrl: site.url, processes: () => processesWith(join(dataDir, 'profiles', profileId)) }
}

/**
 * The helper process that the tests stop. On Linux the system ends the page processes together with a browser that
 * runs with its sandbox, whatever state they are in, so there it is the process for graphics, which is left. On
 * macOS a browser does not end while its process for graphics stands still, so there it is the page processes.
 */
const STANDS_STILL = process.platform === 'darwin' ? 'renderer' : 'gpu-process'
const NO_GRAPHICS_STOP = process.platform === 'darwin' && 'on macOS a browser does not end while its process for graphics stands still'

/** How many processes the line about left-over processes names. */
const endedIn = (line = ''): number => Number(/ count=(\d+)$/.exec(line)?.[1])

/** Stops the processes of the profile that have this type. Returns those of them that are still there. */
function freeze(t: TestContext, { processes }: Watched, type: string): () => string[] {
  const pidOf = (line: string): number => Number.parseInt(line, 10)
  const frozen = new Set(processes().filter((line) => line.includes(` --type=${type} `)).map(pidOf))
  const left = (): string[] => processes().filter((line) => frozen.has(pidOf(line)))
  // A process that is stopped can't end by itself.
  onCleanup(t, () => {
    for (const line of left()) process.kill(pidOf(line), 'SIGKILL')
  })
  for (const pid of frozen) process.kill(pid, 'SIGSTOP')
  assert.ok(frozen.size > 0, processes().join('\n'))
  return left
}

/** A close that takes this long gets a look at what the browser is doing. */
const SLOW_CLOSE_MS = 6_000

/** The text of a file of a process in /proc, or `?` when it can't be read. */
function procText(pid: number, name: string): string {
  try {
    return readFileSync(`/proc/${pid}/${name}`, 'utf8').trim()
  } catch {
    return '?'
  }
}

/** One line for each process of the profile with its state. For the main process also what its main thread waits for. */
function statesOf({ processes }: Watched): string[] {
  let lines: string[]
  try {
    lines = processes()
  } catch {
    return ['the process list was not read']
  }
  return lines.map((line) => {
    const pid = Number.parseInt(line, 10)
    // The helper for crash reports has no type in its command and is not the main process.
    const type = / --type=(\S+)/.exec(line)?.[1] ?? (line.includes('crashpad_handler') ? 'crashpad' : 'main')
    const state = /^State:\s*(.*)$/m.exec(procText(pid, 'status'))?.[1] ?? '?'
    const waits = type === 'main' ? ` syscall=${procText(pid, 'syscall')} wchan=${procText(pid, 'wchan')}` : ''
    return `pid=${pid} type=${type} State: ${state}${waits}`
  })
}

/** Closes the profile and returns how long that took. */
async function closeTimed(watched: Watched): Promise<number> {
  const started = Date.now()
  let states: string[] = []
  // A close that runs into the kill fails its test with no more than a number. This shows what the browser was waiting for.
  const timer = setTimeout(() => {
    if (process.platform === 'linux') states = statesOf(watched)
  }, SLOW_CLOSE_MS).unref()
  try {
    await watched.engine.ok({ type: 'profile.close', profileId: watched.profileId })
  } finally {
    clearTimeout(timer)
  }
  const took = Date.now() - started
  if (took >= SLOW_CLOSE_MS) {
    for (const [index, line] of states.entries()) console.log(`SLOW CLOSE ${index === 0 ? `after ${took} ms ` : ''}${line}`)
  }
  return took
}

const linesWith = (log: string, text: string): string[] => log.split('\n').filter((line) => line.includes(text))

/** Gives the site a cookie that lasts and an item in its storage. */
async function keepSomething({ engine, profileId, siteUrl }: Watched): Promise<void> {
  const context = engine.context(profileId)
  await context.addCookies([{ name: 'fresh', value: 'kept', url: siteUrl, expires: Math.floor(Date.now() / 1_000) + 3_600 }])
  await firstTab(context).evaluate(`localStorage.setItem('fresh', 'kept')`)
}

/**
 * Like `keepSomething`, and the browser has written both before this returns. It writes its cookies when it closes in
 * the ordinary way, and not always when it gets the signal to end. So the profile closes once and opens again with as
 * many tabs on the site as before. The file of the cookies is checked after that close, so that the cookie is in it
 * however the close went.
 */
async function keepWritten(watched: Watched): Promise<void> {
  const { engine, dataDir, profileId, siteUrl } = watched
  const folder = join(dataDir, 'profiles', profileId)
  const tabs = engine.context(profileId).pages().length
  await keepSomething(watched)
  await engine.ok({ type: 'profile.close', profileId })
  // On macOS the browser keeps this file one folder deeper.
  const cookies = [join(folder, 'Default', 'Cookies'), join(folder, 'Default', 'Network', 'Cookies')]
  assert.ok(
    filesWith(folder, 'fresh').some((file) => cookies.includes(file)),
    `the ordinary close did not write the cookie, ${writtenIn(folder)}`,
  )
  await engine.ok({ type: 'profile.open', profileId })
  const context = engine.context(profileId)
  while (context.pages().length < tabs) await context.newPage()
  for (const page of context.pages()) await page.goto(`${siteUrl}/`)
}

/**
 * The browser has marked its profile as ended by the signal. An ordinary close leaves the mark `Normal`. A kill leaves
 * `Crashed`, or the mark of the close before when the browser had only just started. The next browser writes a mark of
 * its own, so this comes before the next start.
 */
function assertEndedBySignal({ dataDir, profileId }: Watched): void {
  const file = join(dataDir, 'profiles', profileId, 'Default', 'Preferences')
  const { profile } = JSON.parse(readFileSync(file, 'utf8')) as { profile?: { exit_type?: string } }
  assert.equal(profile?.exit_type, 'SessionEnded')
}

async function assertKept(engine: Watched['engine'], { dataDir, profileId, siteUrl }: Watched): Promise<void> {
  const written = writtenIn(join(dataDir, 'profiles', profileId))
  await engine.ok({ type: 'profile.open', profileId })
  const context = engine.context(profileId)
  const cookies = await context.cookies(siteUrl)
  assert.deepEqual(cookies.map(({ name, value }) => [name, value]), [['fresh', 'kept']], written)
  await firstTab(context).goto(`${siteUrl}/`)
  assert.equal(await firstTab(context).evaluate(`localStorage.getItem('fresh')`), 'kept')
}

/** The first tab answers, so its page process is there. */
async function assertAnswers(engine: Watched['engine'], profileId: string): Promise<void> {
  const answer = firstTab(engine.context(profileId)).evaluate('1 + 1')
  assert.equal(await Promise.race([answer, sleep(5_000, 'no answer', { ref: false })]), 2)
}

/**
 * Starts a program together with the next browser, in the process group of that browser. Only a process of the same
 * session can join a group, so a script starts the program and then becomes the browser. Returns whether the program
 * is still in the group.
 */
async function addToGroup(t: TestContext, argument: string): Promise<() => boolean> {
  const folder = tempDir(t)
  const [script, ids] = [join(folder, 'start'), join(folder, 'ids')]
  const { chromium } = await loadLibrary()
  const wait = 'setTimeout(() => {}, 120_000)'
  // The program keeps no pipe of the browser open. The library waits for their end.
  const lines = [
    '#!/bin/sh',
    `'${process.execPath}' -e '${wait}' -- ${argument} </dev/null >/dev/null 2>&1 3>&- 4>&- &`,
    `echo "$$ $!" >'${ids}'`,
    `exec '${chromium.executablePath()}' "$@"`,
  ]
  writeFileSync(script, `${lines.join('\n')}\n`, { mode: 0o755 })
  const launch = chromium.launchPersistentContext.bind(chromium)
  t.mock.method(chromium, 'launchPersistentContext', (userDataDir: string, options: Parameters<typeof launch>[1] = {}) =>
    launch(userDataDir, { ...options, executablePath: script }),
  )
  const idsOf = (): number[] => readFileSync(ids, 'utf8').trim().split(' ').map(Number)
  const isThere = (): boolean => {
    const [browser, program] = idsOf()
    return processGroups().some(([pid, group]) => pid === program && group === browser)
  }
  onCleanup(t, () => {
    if (existsSync(ids) && isThere()) process.kill(idsOf()[1] ?? NaN, 'SIGKILL')
  })
  return isThere
}

/** The process id and the group of every running process. */
function processGroups(): number[][] {
  return execFileSync('ps', ['-axo', 'pid=,pgid='], { encoding: 'utf8' }).split('\n').map((line) => line.trim().split(/\s+/).map(Number))
}

test('a browser that ends by the signal leaves no helper process that stands still', { skip: NO_SIGNAL }, async (t) => {
  const watched = await openTwoTabs(t)
  await keepWritten(watched)
  // A profile that starts again has no page process of an extension, which is the one that macOS leaves. Its utility
  // processes are left there every time.
  const left = freeze(t, watched, process.platform === 'darwin' ? 'utility' : STANDS_STILL)
  const count = left().length
  const log = captureLog(t)
  watched.engine.context(watched.profileId).close = () => new Promise(() => {})
  const took = await closeTimed(watched)
  const atOnce = left().length
  assert.ok(took > 2_500 && took < 7_000, `${took} ms`)
  assert.equal(linesWith(log(), SIGNALLED).length, 1, log())
  assert.ok(!log().includes('is killed'), log())
  // On macOS the browser ends most of its page processes itself, also those that stand still.
  assert.ok(atOnce > 0 && atOnce <= count, `${atOnce} of ${count}`)
  await waitFor('every process of the profile to end', () => watched.processes().length === 0, 5_000)
  await waitFor('the line in the log', () => log().includes(LEFT), 1_000)
  const lines = linesWith(log(), LEFT)
  assert.equal(lines.length, 1, log())
  assert.ok(lines[0]?.includes(` warn ${LEFT} count=`) && endedIn(lines[0]) >= 1 && endedIn(lines[0]) <= atOnce, lines[0])
  assert.ok(!log().includes(UNKNOWN), log())
  assertEndedBySignal(watched)
  await assertKept(watched.engine, watched)
})

test('another program with the arguments of a helper process and one in the group of the browser go on after the clean-up', { skip: NO_SIGNAL }, async (t) => {
  const isInGroup = await addToGroup(t, 'other')
  const watched = await openTwoTabs(t)
  assert.ok(isInGroup())
  const left = freeze(t, watched, STANDS_STILL)
  const count = left().length
  const folder = join(watched.dataDir, 'profiles', watched.profileId)
  const wait = 'setTimeout(() => {}, 60_000)'
  // Detached, so it leads a group of its own.
  const other = spawn(process.execPath, ['-e', wait, '--', `--user-data-dir=${folder}`, '--type=renderer'], { detached: true, stdio: 'ignore' })
  onCleanup(t, () => void other.kill('SIGKILL'))
  await waitFor('the other program', () => watched.processes().some((line) => Number.parseInt(line, 10) === other.pid), 5_000)
  const log = captureLog(t)
  await closeTimed(watched)
  await waitFor('the line in the log', () => log().includes(LEFT), 5_000)
  // The news of an end takes a moment.
  await sleep(500)
  assert.deepEqual(left(), [])
  assert.deepEqual([other.exitCode, other.signalCode], [null, null])
  assert.ok(isInGroup(), log())
  // Never one more than stood still. On macOS the browser ends some of them itself.
  const ended = endedIn(linesWith(log(), LEFT)[0])
  assert.ok(ended >= 1 && ended <= count, log())
})

test('a process with a type in the group of a browser that does not name its folder is left and the log says so', { skip: NO_SIGNAL }, async (t) => {
  const isInGroup = await addToGroup(t, '--type=other')
  const watched = await openTwoTabs(t)
  assert.ok(isInGroup())
  const log = captureLog(t)
  watched.engine.context(watched.profileId).close = () => new Promise(() => {})
  await closeTimed(watched)
  await waitFor('the line in the log', () => log().includes(UNKNOWN), 5_000)
  const lines = linesWith(log(), UNKNOWN)
  assert.equal(lines.length, 1, log())
  assert.ok(lines[0]?.endsWith(` warn ${UNKNOWN} count=1`), lines[0])
  assert.ok(!log().includes(LEFT), log())
  await sleep(500)
  assert.ok(isInGroup(), log())
})

for (const [what, script, line] of [
  ['that takes long', (path: string) => `sleep 4\nPATH='${path}'\nexec ps "$@"`, LEFT],
  ['that can not be read', () => 'exit 1', NOT_READ],
] as const) {
  test(`the close of a browser does not wait for a process list ${what}`, { skip: NO_SIGNAL }, async (t) => {
    const watched = await openTwoTabs(t)
    freeze(t, watched, STANDS_STILL)
    const log = captureLog(t)
    const bin = join(watched.dataDir, 'bin')
    mkdirSync(bin)
    const path = process.env.PATH ?? ''
    writeFileSync(join(bin, 'ps'), `#!/bin/sh\n${script(path)}\n`, { mode: 0o755 })
    setEnvironment(t, { PATH: `${bin}${delimiter}${path}` })
    const took = await closeTimed(watched)
    assert.ok(took > 2_500 && took < 5_000, `${took} ms`)
    await waitFor('the line in the log', () => log().includes(line), 10_000)
    // The next browser gets a ps that works.
    setEnvironment(t, { PATH: path })
    await watched.engine.ok({ type: 'profile.open', profileId: watched.profileId })
    await assertAnswers(watched.engine, watched.profileId)
  })
}

test('a browser that ends when it is asked gets no signal and leaves no helper process that stands still', { skip: NO_SIGNAL }, async (t) => {
  const watched = await openTwoTabs(t)
  const left = freeze(t, watched, STANDS_STILL)
  const count = left().length
  const log = captureLog(t)
  const took = await closeTimed(watched)
  const atOnce = left().length
  assert.ok(took > 2_500 && took < 7_000, `${took} ms`)
  assert.ok(!log().includes(SIGNALLED), log())
  assert.ok(!log().includes('is killed'), log())
  // On macOS the browser ends most of its page processes itself, also those that stand still.
  assert.ok(atOnce > 0 && atOnce <= count, `${atOnce} of ${count}`)
  await waitFor('every process of the profile to end', () => watched.processes().length === 0, 5_000)
})

test('a profile that opens again at once keeps its new browser while the old one is cleaned up', { skip: NO_SIGNAL }, async (t) => {
  const watched = await openTwoTabs(t)
  const { engine, profileId } = watched
  const left = freeze(t, watched, STANDS_STILL)
  engine.context(profileId).close = () => new Promise(() => {})
  await closeTimed(watched)
  assert.ok(left().length > 0)
  await engine.ok({ type: 'profile.open', profileId })
  await sleep(4_000)
  assert.deepEqual(left(), [])
  await assertAnswers(engine, profileId)
  assert.ok(watched.processes().some((line) => line.includes(' --type=')))
})

test('a profile that opens again while its old browser is still closing keeps its new browser and the old one is cleaned up', { skip: NO_SIGNAL || NO_GRAPHICS_STOP }, async (t) => {
  await keepWithoutWindow(t)
  const watched = await openTwoTabs(t)
  const { engine, profileId } = watched
  for (const page of engine.context(profileId).pages()) await page.close()
  // The session closes a browser without a tab by itself, so the next open does not wait for the end of that close.
  const left = freeze(t, watched, 'gpu-process')
  const count = left().length
  const log = captureLog(t)
  await waitFor('the profile to stop', () => engine.profile(profileId)?.status === 'stopped', 5_000)
  await engine.ok({ type: 'profile.open', profileId })
  await waitFor('the line in the log', () => log().includes(LEFT), 10_000)
  await waitFor('the old process to end', () => left().length === 0, 1_000)
  // As many as stood still, so none of the new browser is among them.
  assert.ok(linesWith(log(), LEFT)[0]?.endsWith(` count=${count}`), log())
  await assertAnswers(engine, profileId)
})

test('a helper process that ends a moment after its browser is not killed', { skip: NO_SIGNAL }, async (t) => {
  const watched = await openTwoTabs(t)
  const left = freeze(t, watched, 'utility --utility-sub-type=network.mojom.NetworkService')
  const log = captureLog(t)
  watched.engine.context(watched.profileId).close = () => new Promise(() => {})
  await closeTimed(watched)
  await sleep(1_000)
  assert.equal(left().length, 1, log())
  for (const line of left()) process.kill(Number.parseInt(line, 10), 'SIGCONT')
  await waitFor('every process of the profile to end', () => watched.processes().length === 0, 5_000)
  // Longer than a helper process may take.
  await sleep(2_500)
  assert.ok(!log().includes(LEFT), log())
})

for (const [what, close] of [
  ['fails', () => Promise.reject(new Error('no answer'))],
  ['settles', () => Promise.resolve()],
] as const) {
  test(`a browser that goes on after its close ${what} at once ends by a signal and keeps what it had`, { skip: NO_SIGNAL }, async (t) => {
    const watched = await openTwoTabs(t)
    await keepWritten(watched)
    const log = captureLog(t)
    watched.engine.context(watched.profileId).close = close
    // Without an end of the browser the close would wait for ever.
    const took = await Promise.race([closeTimed(watched), sleep(15_000, Infinity, { ref: false })])
    assert.ok(took < 7_000, `${took} ms`)
    assert.equal(linesWith(log(), SIGNALLED).length, 1, log())
    assertEndedBySignal(watched)
    await waitFor('every process of the profile to end', () => watched.processes().length === 0, 5_000)
    await assertKept(watched.engine, watched)
  })
}

test('a stop of the engine keeps the cookie of a browser that does not end when it is asked', { skip: NO_SIGNAL }, async (t) => {
  const watched = await openTwoTabs(t)
  await keepWritten(watched)
  watched.engine.context(watched.profileId).close = () => new Promise(() => {})
  const started = Date.now()
  assert.equal(await watched.engine.engine.stop(), true)
  const took = Date.now() - started
  assert.ok(took < 5_000, `${took} ms`)
  assertEndedBySignal(watched)
  await assertKept(await startLiveEngine(t, watched.dataDir), watched)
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
