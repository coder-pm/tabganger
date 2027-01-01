// Profiles that run in the installed Google Chrome. Most tests have a stand-in for it, so they run without one.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readdirSync, readlinkSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import type { BrowserType } from 'patchright'
import type { PatchrightSession } from '../../src/browser/patchright.ts'
import { chromePath, PatchrightDriver } from '../../src/browser/patchright.ts'
import type { EngineConfig } from '../../src/engine.ts'
import type { BrowserKind } from '../../src/profiles.ts'
import type { ProfileView } from '../../src/protocol.ts'
import { Acting } from '../helpers/acting.ts'
import { onCleanup, setEnvironment, tempDir } from '../helpers/cleanup.ts'
import { BROWSERS_DIR } from '../helpers/environment.ts'
import { TestEngine, WatchedDriver } from '../helpers/in-process.ts'
import { loadLibrary } from '../helpers/library.ts'
import { captureLog } from '../helpers/log.ts'
import { decodePng } from '../helpers/png.ts'
import { firstTab, windowIdOf } from '../helpers/user.ts'
import { browsersIn, processesWith, waitFor } from '../helpers/wait.ts'
import { given, startSite } from '../site/server.ts'

/** `1` stands for the usual place of Google Chrome. Any other value is the path of its file. */
const { TABGANGER_TEST_CHROME } = process.env
const NO_CHROME = !TABGANGER_TEST_CHROME && 'set TABGANGER_TEST_CHROME=1 to run it in the installed Google Chrome'
/** On macOS Chrome does not start through a link to its file. */
const NO_STAND_IN = process.platform === 'darwin' && !TABGANGER_TEST_CHROME && 'on macOS it needs the installed Google Chrome, set TABGANGER_TEST_CHROME=1 to run it'

const NO_CHANGE = process.platform === 'darwin' && 'on macOS the stand-in is the installed Google Chrome, which a test does not change'

const NOT_FOUND = 'the browser process was not found'
const MISSING =
  'This profile runs in Google Chrome, which is not installed on this computer. Install Google Chrome, or use a profile that runs in the browser of Tabganger.'
const NO_ANSWER =
  'Google Chrome started and did not answer Tabganger in time. Try once more: a first start on a slow computer can take that long. If it happens again, a policy of a company or of an administrator can be the cause. Tabganger does not get around it. Use a profile that runs in the browser of Tabganger then.'
const BUTTON = given('<button id="go" type="button" onclick="this.textContent = \'Clicked\'">Go</button>')

function realChrome(): string {
  const file = TABGANGER_TEST_CHROME === '1' ? chromePath() : TABGANGER_TEST_CHROME
  assert.ok(file && existsSync(file), `TABGANGER_TEST_CHROME is set and Google Chrome is not at ${file ?? 'a usual place'}`)
  return file
}

/** A file that starts a browser and is not the one of the own browser. */
async function standIn(t: TestContext): Promise<string> {
  if (process.platform === 'darwin') return realChrome()
  // The driver names the folder of the browsers before the library is loaded.
  await new PatchrightDriver({ browsersDir: BROWSERS_DIR, tmpDir: tempDir(t) }).status()
  const link = join(tempDir(t), 'chrome')
  symlinkSync((await loadLibrary()).chromium.executablePath(), link)
  return link
}

/** A program that starts and answers nothing, as Chrome does when a policy forbids remote debugging. */
function silentChrome(t: TestContext): string {
  const file = join(tempDir(t), 'chrome')
  writeFileSync(file, '#!/bin/sh\nwhile :; do sleep 1; done\n', { mode: 0o755 })
  return file
}

interface Brand {
  brand: string
  version: string
}

type DriverOptions = Partial<ConstructorParameters<typeof WatchedDriver>[0]>

interface StartOptions {
  Driver?: typeof WatchedDriver
  browser?: BrowserKind
  dataDir?: string
  config?: Partial<EngineConfig>
}

/** An agent with a profile that runs in Google Chrome, or in the browser that is named. */
async function start(
  t: TestContext,
  options: DriverOptions,
  { Driver = WatchedDriver, browser = 'chrome', dataDir = tempDir(t), config = {} }: StartOptions = {},
): Promise<Acting> {
  const site = await startSite()
  onCleanup(t, () => site.close())
  const driver = new Driver({ browsersDir: BROWSERS_DIR, tmpDir: join(dataDir, 'tmp'), ...options })
  const engine = await new TestEngine(t, driver, dataDir, { ...config, limits: { pace: 0.05, submitMs: 50 } }).start()
  const context = (profileId: string): PatchrightSession['context'] => {
    const session = driver.sessions.get(join(dataDir, 'profiles', profileId))
    assert.ok(session)
    return session.context
  }
  const [{ id } = await create(engine, 'work', browser)] = engine.state.profiles
  return new Acting(Object.assign(engine, { driver, context }), site, dataDir, id)
}

async function create(engine: TestEngine, name: string, browser: BrowserKind): Promise<ProfileView> {
  return (await engine.ok({ type: 'profiles.create', name, browser })).profile as ProfileView
}

/** The command line of the one browser of the profile, whose process the engine has to know. */
function commandLine({ engine, dataDir, profileId }: Acting, log: string): string {
  const [line = '', ...others] = browsersIn(join(dataDir, 'profiles', profileId))
  assert.deepEqual(others, [])
  assert.equal(engine.profile(profileId)?.pid, Number.parseInt(line, 10))
  assert.ok(!log.includes(NOT_FOUND), log)
  return line
}

async function readAndClick(acting: Acting): Promise<void> {
  await acting.open(BUTTON)
  await acting.act([{ type: 'click', ref: await acting.ref('button', 'Go') }])
  await acting.ref('button', 'Clicked')
}

/** Where a browser keeps its crash reports when nothing else is said, below the home folder. */
const USUAL_CRASH_FOLDERS = [
  'Library/Application Support/Google/Chrome/Crashpad',
  'Library/Application Support/Google/Chrome for Testing/Crashpad',
  '.config/google-chrome/Crash Reports',
  '.config/google-chrome-for-testing/Crash Reports',
]

/** Gives the browsers of the test another home folder, so that the test can look at what they make there. */
function otherHome(t: TestContext): string {
  const home = tempDir(t)
  setEnvironment(t, { HOME: home, CFFIXED_USER_HOME: home, XDG_CONFIG_HOME: join(home, '.config') })
  return home
}

/** Crashes the page of the agent and deletes the profile. */
async function checkCrashReports({ engine, dataDir, profileId, page }: Acting, home: string): Promise<void> {
  const folder = join(dataDir, 'profiles', profileId)
  const reports = join(folder, 'Crashpad')
  const dumps = (): string[] =>
    existsSync(reports) ? readdirSync(reports, { recursive: true, encoding: 'utf8' }).filter((name) => name.endsWith('.dmp')) : []
  assert.deepEqual(dumps(), [])
  const protocol = await engine.context(profileId).newCDPSession(page)
  // It never answers.
  protocol.send('Page.crash').catch(() => {})
  await waitFor('the crash report', () => dumps().length > 0, 15_000)
  assert.ok(processesWith(`--database=${reports}`).length > 0)
  assert.deepEqual(USUAL_CRASH_FOLDERS.filter((name) => existsSync(join(home, name))), [])

  await engine.ok({ type: 'profiles.delete', profileId })
  assert.equal(existsSync(folder), false)
}

const failsToOpen = async (acting: Acting): Promise<string> =>
  (await acting.agent.fails(502, 'browser_launch_failed', 'POST', '/profiles/work/tabs', { body: { url: acting.site.url } })).message

test('an agent reads and clicks in a profile that runs in Google Chrome', { skip: NO_STAND_IN }, async (t) => {
  const log = captureLog(t)
  const file = await standIn(t)
  const acting = await start(t, { chromePath: file })
  await readAndClick(acting)
  assert.ok(commandLine(acting, log()).includes(` ${file} `))
  const { profiles } = (await acting.agent.call('GET', '/profiles')).body as { profiles: ProfileView[] }
  assert.deepEqual(profiles.map(({ name, browser, status }) => [name, browser, status]), [['work', 'chrome', 'running']])
})

test('a profile in Google Chrome does not need the own browser', { skip: NO_STAND_IN }, async (t) => {
  class WithoutOwn extends WatchedDriver {
    override status(): Promise<{ installed: boolean }> {
      return Promise.resolve({ installed: false })
    }
  }
  const log = captureLog(t)
  const acting = await start(t, { chromePath: await standIn(t) }, { Driver: WithoutOwn })
  assert.equal(acting.engine.state.browser.status, 'missing')
  await readAndClick(acting)
  commandLine(acting, log())
  await create(acting.engine, 'lab-a', 'own')
  await acting.agent.fails(503, 'browser_missing', 'POST', '/profiles/lab-a/tabs', { body: { url: acting.site.url } })
})

for (const [what, make] of [
  ['nothing', () => {}],
  ['a folder', mkdirSync],
] as const) {
  test(`without Google Chrome the call says so and nothing is started: ${what} at its place`, async (t) => {
    const log = captureLog(t)
    const file = join(tempDir(t), 'chrome')
    make(file)
    const acting = await start(t, { chromePath: file })
    assert.equal(await failsToOpen(acting), MISSING)
    assert.match(log(), / error the browser did not start .*reason=chrome_missing/)
    assert.deepEqual(processesWith(acting.dataDir), [])
    assert.deepEqual(readdirSync(join(acting.dataDir, 'tmp')), [])
  })
}

test('a Google Chrome that does not answer is ended and the call says so', async (t) => {
  const log = captureLog(t)
  const acting = await start(t, { chromePath: silentChrome(t), chromeStartLimitMs: 1_500 })
  const started = Date.now()
  assert.equal(await failsToOpen(acting), NO_ANSWER)
  const took = Date.now() - started
  assert.ok(took >= 1_500 && took < 8_000, `${took} ms`)
  assert.match(log(), / error the browser did not start .*reason=chrome_no_answer/)
  assert.ok(!log().includes(NOT_FOUND), log())
  // A process that was killed can still be in the list for a moment.
  await waitFor('the process to end', () => processesWith(acting.dataDir).length === 0, 2_000)
  assert.deepEqual(readdirSync(join(acting.dataDir, 'tmp')), [])
})

test('a Google Chrome that is gone since the last start is missing at the next one', async (t) => {
  const file = silentChrome(t)
  const acting = await start(t, { chromePath: file, chromeStartLimitMs: 1_500 })
  assert.equal(await failsToOpen(acting), NO_ANSWER)
  rmSync(file)
  assert.equal(await failsToOpen(acting), MISSING)
})

test('a profile whose Google Chrome did not answer starts when it answers again', { skip: NO_STAND_IN }, async (t) => {
  const log = captureLog(t)
  const dataDir = tempDir(t)
  const before = await start(t, { chromePath: silentChrome(t), chromeStartLimitMs: 1_500 }, { dataDir })
  assert.equal(await failsToOpen(before), NO_ANSWER)
  assert.equal(await before.engine.engine.stop(), true)

  const after = await start(t, { chromePath: await standIn(t) }, { dataDir })
  assert.equal(after.profileId, before.profileId)
  await readAndClick(after)
  commandLine(after, log())
})

test('a profile in the own browser is started as before beside one in Google Chrome', { skip: NO_STAND_IN }, async (t) => {
  const log = captureLog(t)
  const file = await standIn(t)
  const { chromium } = await loadLibrary()
  type Launch = BrowserType['launchPersistentContext']
  const launch = chromium.launchPersistentContext.bind(chromium)
  const files = new Map<string, unknown>()
  t.mock.method(chromium, 'launchPersistentContext', (folder: string, options: NonNullable<Parameters<Launch>[1]> = {}) => {
    files.set(folder, 'executablePath' in options ? options.executablePath : 'none given')
    return launch(folder, options)
  })
  const acting = await start(t, { chromePath: file })
  const { id } = await create(acting.engine, 'lab-a', 'own')
  await acting.open('/')
  await acting.agent.openTab('lab-a', `${acting.site.url}/`)
  const folderOf = (profileId: string): string => join(acting.dataDir, 'profiles', profileId)
  assert.deepEqual([...files], [[folderOf(acting.profileId), file], [folderOf(id), 'none given']])
  commandLine(acting, log())
  assert.ok(browsersIn(folderOf(id))[0]?.includes(` ${chromium.executablePath()} `))
})

test('the crash reports of the own browser stay in the folder of the profile and go with it', async (t) => {
  const home = otherHome(t)
  const acting = await start(t, {}, { browser: 'own' })
  await acting.open('/')
  await checkCrashReports(acting, home)
})

test('the crash reports of Google Chrome stay in the folder of the profile and go with it', { skip: NO_STAND_IN }, async (t) => {
  const home = otherHome(t)
  const acting = await start(t, { chromePath: await standIn(t) })
  await acting.open('/')
  await checkCrashReports(acting, home)
})

const setHeadless = ({ engine }: Acting, profileId: string): Promise<unknown> => engine.ok({ type: 'profiles.update', profileId, headless: true })

/** Notes each start of a browser from here on. `onAnswer` is called when the browser runs, before the engine goes on. */
async function watchStarts(t: TestContext, onAnswer: () => void = () => {}): Promise<string[]> {
  await new PatchrightDriver({ browsersDir: BROWSERS_DIR, tmpDir: tempDir(t) }).status()
  const { chromium } = await loadLibrary()
  type Launch = BrowserType['launchPersistentContext']
  const launch = chromium.launchPersistentContext.bind(chromium)
  const starts: string[] = []
  t.mock.method(chromium, 'launchPersistentContext', async (folder: string, options: NonNullable<Parameters<Launch>[1]> = {}) => {
    starts.push(`${folder.includes('/profiles/') ? 'profile' : 'identity'} ${options.executablePath === undefined ? 'own' : 'chrome'}`)
    const context = await launch(folder, options)
    onAnswer()
    return context
  })
  return starts
}

test('without a window each kind of browser is asked once what it is', { skip: NO_STAND_IN }, async (t) => {
  const log = captureLog(t)
  const home = otherHome(t)
  const starts = await watchStarts(t)
  const acting = await start(t, { chromePath: await standIn(t) })
  const { id } = await create(acting.engine, 'lab-a', 'own')
  for (const profileId of [acting.profileId, id]) await setHeadless(acting, profileId)
  const open = async (profileId: string): Promise<string[]> => {
    await acting.agent.openTab(profileId, `${acting.site.url}/`)
    const page = acting.engine.context(profileId).pages().at(-1)
    const userAgent = await page?.evaluate<string>('navigator.userAgent')
    assert.match(userAgent ?? '', / Chrome\//)
    assert.doesNotMatch(userAgent ?? '', /HeadlessChrome/)
    await acting.engine.ok({ type: 'profile.close', profileId })
    return starts.splice(0)
  }
  assert.deepEqual(await open(acting.profileId), ['identity chrome', 'profile chrome'])
  assert.deepEqual(await open(id), ['identity own', 'profile own'])
  assert.deepEqual(await open(acting.profileId), ['profile chrome'])
  assert.deepEqual(await open(id), ['profile own'])
  assert.doesNotMatch(log(), / warn /)
  // The browser that is only asked keeps its crash reports in its own folder, which goes with it.
  assert.deepEqual(USUAL_CRASH_FOLDERS.filter((name) => existsSync(join(home, name))), [])
  assert.deepEqual(readdirSync(join(acting.dataDir, 'tmp')), [])
})

test('without a window Google Chrome is asked again after its file has changed', { skip: NO_CHANGE }, async (t) => {
  const starts = await watchStarts(t)
  const file = await standIn(t)
  const acting = await start(t, { chromePath: file })
  await setHeadless(acting, acting.profileId)
  const open = async (): Promise<string[]> => {
    await acting.agent.openTab(acting.profileId, `${acting.site.url}/`)
    await acting.engine.ok({ type: 'profile.close', profileId: acting.profileId })
    return starts.splice(0)
  }
  assert.deepEqual(await open(), ['identity chrome', 'profile chrome'])
  assert.deepEqual(await open(), ['profile chrome'])
  // The new link leads to the same file, so only the link itself is another one.
  const target = readlinkSync(file)
  rmSync(file)
  symlinkSync(target, file)
  assert.deepEqual(await open(), ['identity chrome', 'profile chrome'])
  assert.deepEqual(await open(), ['profile chrome'])
})

test('without a window Google Chrome is asked once more when its file changes while it is asked', { skip: NO_CHANGE }, async (t) => {
  const file = await standIn(t)
  // Only with the installed Google Chrome are there two files that say different things. Without it the new link leads
  // to the same file, so the starts are checked in every run and what the page sees only with it.
  const target = TABGANGER_TEST_CHROME ? realChrome() : readlinkSync(file)
  let hasChanged = false
  const starts = await watchStarts(t, () => {
    if (hasChanged) return
    hasChanged = true
    symlinkSync(target, `${file}.new`)
    renameSync(`${file}.new`, file)
  })
  // The first start of the installed Google Chrome on a computer can take most of the time that the engine gives it.
  // This test is about the second question and not about that time.
  const acting = await start(t, { chromePath: file, identityLimitMs: 60_000, chromeStartLimitMs: 60_000 })
  await setHeadless(acting, acting.profileId)
  // The limits above do not count beyond the time of the call, which is 30 s when nothing else is said.
  await acting.agent.openTab(acting.profileId, `${acting.site.url}/`, { timeoutMs: 150_000 })
  assert.deepEqual(starts.splice(0), ['identity chrome', 'identity chrome', 'profile chrome'])
  if (TABGANGER_TEST_CHROME) {
    const protocol = await acting.engine.context(acting.profileId).newCDPSession(acting.page)
    const version = (await protocol.send('Browser.getVersion')).product.split('/')[1] ?? ''
    const said = await acting.page.evaluate<{ userAgent: string; fullVersionList: Brand[] }>(
      `navigator.userAgentData.getHighEntropyValues(['fullVersionList']).then(({ fullVersionList }) => ({ userAgent: navigator.userAgent, fullVersionList }))`,
    )
    assert.equal(said.fullVersionList.find(({ brand }) => brand === 'Google Chrome')?.version, version)
    assert.ok(said.userAgent.includes(` Chrome/${version.split('.')[0]}.`), said.userAgent)
  }
  await acting.engine.ok({ type: 'profile.close', profileId: acting.profileId })
  await acting.agent.openTab(acting.profileId, `${acting.site.url}/`)
  assert.deepEqual(starts, ['profile chrome'])
})

test('a Google Chrome that does not answer without a window is started once and ended', async (t) => {
  const log = captureLog(t)
  const starts = await watchStarts(t)
  const acting = await start(t, { chromePath: silentChrome(t), identityLimitMs: 1_500, chromeStartLimitMs: 1_500 })
  await setHeadless(acting, acting.profileId)
  // The next call asks again.
  for (let n = 0; n < 2; n++) {
    assert.equal(await failsToOpen(acting), NO_ANSWER)
    assert.deepEqual(starts.splice(0), ['identity chrome'])
    await waitFor('the process to end', () => processesWith(acting.dataDir).length === 0, 2_000)
  }
  assert.ok(!log().includes(NOT_FOUND), log())
  assert.deepEqual(readdirSync(join(acting.dataDir, 'tmp')), [])
})

test('a stop of the engine ends a Google Chrome that is asked what it is and starts none after it', async (t) => {
  const acting = await start(t, { chromePath: silentChrome(t), identityLimitMs: 60_000, chromeStartLimitMs: 1_500 }, { config: { closeLimitMs: 300 } })
  await setHeadless(acting, acting.profileId)
  const opening = acting.agent.openTab(acting.profileId, acting.site.url).catch(() => null)
  await waitFor('the start', () => processesWith(join(acting.dataDir, 'tmp', 'identity-')).length > 0)
  // The start that waited for the answer starts no Chrome in the folder of the profile afterwards.
  assert.equal(await acting.engine.engine.stop(), true)
  await opening
  assert.equal(processesWith(acting.dataDir).length, 0)
})

test('a stop of the engine ends each Google Chrome that is asked what it is when its file has changed in between', async (t) => {
  // The link stays as it is and the file that it leads to changes.
  const target = silentChrome(t)
  const file = join(tempDir(t), 'chrome')
  symlinkSync(target, file)
  const acting = await start(t, { chromePath: file, identityLimitMs: 60_000, chromeStartLimitMs: 1_500 }, { config: { closeLimitMs: 300 } })
  const { id } = await create(acting.engine, 'lab-a', 'chrome')
  const asked = (): number => browsersIn(join(acting.dataDir, 'tmp', 'identity-')).length
  const openings: Array<Promise<unknown>> = []
  for (const [n, profileId] of [acting.profileId, id].entries()) {
    await setHeadless(acting, profileId)
    openings.push(acting.agent.openTab(profileId, acting.site.url).catch(() => null))
    await waitFor('the start', () => asked() === n + 1)
    utimesSync(target, 0, 0)
  }
  assert.equal(await acting.engine.engine.stop(), true)
  await Promise.all(openings)
  assert.equal(processesWith(acting.dataDir).length, 0)
})

test('the installed Google Chrome', { skip: NO_CHROME }, async (t) => {
  const file = realChrome()
  const home = otherHome(t)
  const log = captureLog(t)
  const acting = await start(t, TABGANGER_TEST_CHROME === '1' ? {} : { chromePath: file })
  await readAndClick(acting)
  const line = commandLine(acting, log())
  assert.ok(line.includes(` ${file} `) && line.includes(' --no-startup-window'), line)
  const brands = await acting.page.evaluate<string[]>('navigator.userAgentData.brands.map(({ brand }) => brand)')
  assert.ok(brands.includes('Google Chrome'), brands.join())
  const picture = decodePng((await acting.agent.capture(`/tabs/${acting.tabId}/capture`, { format: 'png' })).bytes)
  assert.ok(picture.width > 0 && picture.height > 0)

  // The start leaves one empty tab. The tab of the agent is alone in a window of its own.
  const context = acting.engine.context(acting.profileId)
  assert.deepEqual(context.pages().map((page) => page.url()), ['about:blank', new URL(acting.site.url + BUTTON).href])
  assert.notEqual(await windowIdOf(context, firstTab(context)), await windowIdOf(context, acting.page))
  assert.ok(!log().includes('a new tab was not made in the background'), log())

  // The same without a window.
  await acting.engine.ok({ type: 'profile.close', profileId: acting.profileId })
  await setHeadless(acting, acting.profileId)
  await readAndClick(acting)
  assert.ok(commandLine(acting, log()).includes(' --headless'))
  const said = await acting.page.evaluate<{ userAgent: string; brands: Brand[]; fullVersionList: Brand[] }>(
    `navigator.userAgentData.getHighEntropyValues(['fullVersionList']).then(({ brands, fullVersionList }) => ({ userAgent: navigator.userAgent, brands, fullVersionList }))`,
  )
  assert.match(said.userAgent, / Chrome\//)
  assert.doesNotMatch(said.userAgent, /HeadlessChrome/)
  assert.ok(said.brands.some(({ brand }) => brand === 'Google Chrome'), JSON.stringify(said))
  assert.match(said.fullVersionList.find(({ brand }) => brand === 'Google Chrome')?.version ?? '', /^\d+\.\d+\.\d+\.\d+$/)

  await checkCrashReports(acting, home)
})
