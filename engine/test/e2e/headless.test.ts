import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from 'node:fs'
import type { IncomingHttpHeaders } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { after, test } from 'node:test'
import type { BrowserType } from 'patchright'
import { sendReadHints, sentUserAgents } from '../../src/browser/identity.ts'
import { PatchrightSession } from '../../src/browser/patchright.ts'
import type { Limits } from '../../src/limits.ts'
import type { ProfileView } from '../../src/protocol.ts'
import { within } from '../../src/time.ts'
import { Acting, startActing } from '../helpers/acting.ts'
import { onCleanup, tempDir } from '../helpers/cleanup.ts'
import { BROWSERS_DIR } from '../helpers/environment.ts'
import { TestEngine, WatchedDriver } from '../helpers/in-process.ts'
import { loadLibrary } from '../helpers/library.ts'
import { captureLog } from '../helpers/log.ts'
import { decodePng } from '../helpers/png.ts'
import { playServices, SERVICES } from '../helpers/services.ts'
import type { Page } from '../helpers/user.ts'
import { firstTab } from '../helpers/user.ts'
import { browsersIn, waitFor } from '../helpers/wait.ts'
import { escapeHtml } from '../site/html.ts'
import { given, startSite } from '../site/server.ts'

/**
 * A folder with what the engine downloads and nothing else. The folder of the tests can also hold the headless
 * shell, with which a wrong start would work here and fail for a user. One folder for all tests, because the
 * browser library takes only one in a process.
 */
const browsers = mkdtempSync(join(tmpdir(), 'tabganger-test-browsers-'))
after(() => rmSync(browsers, { recursive: true, force: true }))
if (existsSync(BROWSERS_DIR)) {
  for (const name of readdirSync(BROWSERS_DIR)) if (/^(chromium|ffmpeg)-/.test(name)) symlinkSync(join(BROWSERS_DIR, name), join(browsers, name))
}

/** The user has a minute, so a call that waits for one can be told from one that does not. */
const TIMES: Partial<Limits> = { submitMs: 500, challengeGraceMs: 400, challengeLookMs: 50, challengeMs: 60_000, challengeLateLookMs: 60_000 }
const NO_WAIT_MS = 20_000
const click = (selector: string): object => ({ type: 'click', selector })

/** An agent whose profile is set to run without a window. */
async function start(t: TestContext, headless = true): Promise<Acting> {
  const acting = await startActing(t, TIMES, {}, browsers)
  await setHeadless(acting, headless)
  return acting
}

const setHeadless = (acting: Acting, headless: boolean): Promise<unknown> =>
  acting.engine.ok({ type: 'profiles.update', profileId: acting.profileId, headless })
const openWindow = (acting: Acting): Promise<Record<string, unknown>> => acting.engine.ok({ type: 'profile.open', profileId: acting.profileId })
const close = (acting: Acting): Promise<unknown> => acting.engine.ok({ type: 'profile.close', profileId: acting.profileId })
const folderOf = (acting: Acting): string => join(acting.dataDir, 'profiles', acting.profileId)
/** The command line of the browser of the profile. */
function commandLine(acting: Acting): string {
  const [line = '', ...others] = browsersIn(folderOf(acting))
  assert.deepEqual([line === '', others], [false, []])
  return line
}
/** What the list says and how the browser was started. */
async function mode(acting: Acting): Promise<{ headless: boolean; hasWindow: boolean; isHeadless: boolean }> {
  const { profiles } = (await acting.agent.call('GET', '/profiles')).body as { profiles: ProfileView[] }
  const [{ headless, hasWindow } = { headless: false, hasWindow: false }] = profiles
  return { headless, hasWindow, isHeadless: / --headless(=| |$)/.test(commandLine(acting)) }
}

const WINDOWLESS = { headless: true, hasWindow: false, isHeadless: true }

test('an agent reads, clicks, types and captures in a profile without a window', async (t) => {
  const acting = await start(t)
  const page = await acting.open(
    given('<button id="go" type="button" onclick="this.textContent = \'Clicked\'">Go</button><input id="text" aria-label="Text"><div style="height:3000px"></div>'),
  )
  assert.deepEqual(await mode(acting), WINDOWLESS)
  // The window has the width that the browser gives it. A viewport set by the library would be 1280 wide.
  const width = process.platform === 'darwin' ? 1200 : 1050
  assert.deepEqual(await page.evaluate('[screen.width, screen.height, innerWidth, devicePixelRatio]'), [1440, 900, width, 1])
  // The scrollbar takes room, as in a window. On a Mac it can lie over the page and take none.
  const inside = await page.evaluate<number>('document.documentElement.clientWidth')
  assert.ok(process.platform === 'darwin' ? inside <= width : inside < width, `${inside} of ${width}`)

  await acting.act([click('#go'), { type: 'type', selector: '#text', text: 'Hello' }])
  const { elements } = await acting.content()
  assert.deepEqual(elements.map(({ name, value }) => [name, value]), [['Clicked', undefined], ['Text', 'Hello']])

  const picture = decodePng((await acting.agent.capture(`/tabs/${acting.tabId}/capture`, { format: 'png' })).bytes)
  assert.ok(picture.height > 3_000, `${picture.height} rows`)
  const print = await acting.agent.capture(`/tabs/${acting.tabId}/capture`, { format: 'pdf' })
  assert.equal(print.bytes.subarray(0, 5).toString(), '%PDF-')
})

test('the user opens the running profile: it gets a window until it is closed', async (t) => {
  const acting = await start(t)
  await acting.open('/')
  const { tabId } = acting
  assert.deepEqual(await openWindow(acting), { closedTabs: 1 })
  await acting.agent.fails(404, 'tab_not_found', 'GET', `/tabs/${tabId}/content`)
  assert.deepEqual(await mode(acting), { headless: true, hasWindow: true, isHeadless: false })
  assert.equal(acting.engine.driver.launches, 2)

  // The window is there now. The agent works in it and a second open closes nothing.
  await acting.open('/')
  assert.deepEqual(await openWindow(acting), { closedTabs: 0 })
  await acting.content()
  assert.equal(acting.engine.driver.launches, 2)

  await close(acting)
  await acting.open('/')
  assert.deepEqual(await mode(acting), WINDOWLESS)
})

test('the user opens the stopped profile: it gets a window', async (t) => {
  const acting = await start(t)
  assert.deepEqual(await openWindow(acting), { closedTabs: 0 })
  assert.deepEqual(await mode(acting), { headless: true, hasWindow: true, isHeadless: false })
})

test('a change of the setting counts from the next start', async (t) => {
  const acting = await start(t, false)
  await acting.open('/')
  await setHeadless(acting, true)
  await acting.open('/')
  assert.deepEqual(await mode(acting), { headless: true, hasWindow: true, isHeadless: false })
  await close(acting)
  await acting.open('/')
  assert.deepEqual(await mode(acting), WINDOWLESS)
  await setHeadless(acting, false)
  await acting.open('/')
  assert.deepEqual(await mode(acting), { headless: false, hasWindow: false, isHeadless: true })
  await close(acting)
  await acting.open('/')
  assert.deepEqual(await mode(acting), { headless: false, hasWindow: true, isHeadless: false })
})

const WAY_OUT = 'and to close the profile again. Then open the page again. The tab is closed when the window opens.'
/** What a call gets at each page of the test site, with a window and without one. */
const PAGES = {
  '/challenge': {
    code: 'challenge_required',
    shown: 'The site shows a check that only a person can pass, such as a CAPTCHA. Ask the user to solve it in the browser window, then repeat the call on this tab.',
    windowless: `The site shows a check that only a person can pass (such as a CAPTCHA) and this profile runs without a window. Ask the user to open the profile in a window, to pass the check on this site there ${WAY_OUT}`,
  },
  '/account': {
    code: 'login_required',
    shown: 'The site sent the tab to a page to sign in. Ask the user to sign in there, then repeat the call on this tab. Send "allowLogin": true to get the page as it is.',
    windowless: `The site sent the tab to a page to sign in and this profile runs without a window. Ask the user to open the profile in a window, to sign in on this site there ${WAY_OUT} Send "allowLogin": true to get the page as it is.`,
  },
}

test('a check and a login without a window say how to get one and nobody is waited for', async (t) => {
  const acting = await start(t)
  const shown = t.mock.method(PatchrightSession.prototype, 'showTab')
  for (const [path, { code, windowless }] of Object.entries(PAGES)) {
    const started = Date.now()
    const failure = await acting.agent.fails(409, code, 'POST', '/profiles/work/tabs', { body: { url: acting.site.url + path } })
    assert.ok(Date.now() - started < NO_WAIT_MS, `${path} took ${Date.now() - started} ms`)
    assert.deepEqual([failure.message, failure.headless], [windowless, true])
    // The next call on the tab says the same.
    assert.ok(failure.tabId)
    if (code === 'challenge_required') {
      const again = await acting.agent.fails(409, code, 'GET', `/tabs/${failure.tabId}/content`)
      assert.deepEqual([again.message, again.headless], [windowless, true])
    }
  }
  assert.equal(shown.mock.callCount(), 0)
  assert.ok(acting.engine.states.every(({ attention }) => attention.length === 0))
})

test('a check that passes by itself without a window does not end the call', async (t) => {
  const acting = await startActing(t, { ...TIMES, challengeGraceMs: 10_000 }, {}, browsers)
  await setHeadless(acting, true)
  assert.equal((await acting.agent.openTab('work', `${acting.site.url}/challenge?ms=600&by=page`)).title, 'Cleared')
  assert.deepEqual(await mode(acting), WINDOWLESS)
})

test('a check and a login in a window have their text without the field', async (t) => {
  const acting = await start(t, false)
  // What counts is the browser that runs and not the setting.
  await acting.open('/')
  await setHeadless(acting, true)
  for (const [path, { code, shown }] of Object.entries(PAGES)) {
    const body = { url: acting.site.url + path, challengeTimeoutMs: 100 }
    const failure = await acting.agent.fails(409, code, 'POST', '/profiles/work/tabs', { body })
    assert.deepEqual([failure.message, 'headless' in failure], [shown, false])
  }
})

test('the check of a service in a page and one in an opened tab say how to get a window', async (t) => {
  const acting = await start(t)
  await playServices(acting, '<input id="box">')
  await acting.open(given(`<iframe id="check" src="${SERVICES.hCaptcha}" width="304" height="78"></iframe>`))
  const inPage = await acting.fails(409, 'challenge_required', [click('#check')])
  assert.deepEqual(
    [inPage.message, inPage.headless],
    [`This part of the page is a check of hCaptcha that only the user can do and this profile runs without a window. Ask the user to open the profile in a window and to leave it open while you work on this page. Then open the page again. The tab is closed when the window opens.`, true],
  )

  // The opened tab shows a challenge and sends a form a moment later, about which the user would be asked.
  const popup = given(`<form id="pass" action="/given"><input type="hidden" name="body" value="x"></form><script>document.title = 'Just a moment...'; setTimeout(() => { document.title = 'Just a moment...'; document.getElementById('pass').requestSubmit() }, 700)</script>`)
  const stays = popup.replace(encodeURIComponent('value="x"'), encodeURIComponent(`value="<script>document.title = 'Just a moment...'</script>"`))
  await acting.open(given(`<button id="go" type="button">Go</button><script>document.getElementById('go').onclick = () => { window.open(${JSON.stringify(stays)}) }</script>`))
  const opened = await acting.fails(409, 'challenge_required', [click('#go'), { type: 'wait', ms: 1_500 }])
  assert.deepEqual(
    [opened.message, opened.headless, opened.tabId],
    ['A tab that this page has opened shows a check that only a person can pass and this profile runs without a window. Ask the user to open the profile in a window, to pass the check on this site there and to close the profile again. Then open the page again. The tabs are closed when the window opens.', true, acting.tabId],
  )
  assert.deepEqual(acting.questions, [])
})

test('an agent can not change the setting', async (t) => {
  const acting = await start(t)
  for (const body of [{ headless: false }, { name: 'other', headless: false }]) {
    await acting.agent.fails(400, 'bad_request', 'PATCH', '/profiles/work', { body })
  }
  assert.deepEqual([acting.engine.profile(acting.profileId)?.name, acting.engine.profile(acting.profileId)?.headless], ['work', true])
})

interface Said {
  userAgent: string
  appVersion: string
  hints: Record<string, unknown>
}

/** Reads what a page or a worker is told about the browser. */
const SAY = `const say = async () => ({
  userAgent: navigator.userAgent,
  appVersion: navigator.appVersion,
  hints: await navigator.userAgentData.getHighEntropyValues(['architecture', 'bitness', 'fullVersionList', 'model', 'platformVersion', 'uaFullVersion', 'wow64', 'formFactors']),
})`
/** The first script of the page asks. */
const SAYS = `<script>${SAY}; window.said = {}; const note = (name) => (value) => { said[name] = value }; say().then(note('page'))</script>`
/** A frame of another site passes on what its first script was told. */
const FRAME = `<script>${SAY}; say().then((said) => parent.postMessage(said, '*'))</script>`
const SERVICE_WORKER = `/script?body=${encodeURIComponent(`${SAY}; onmessage = ({ ports: [port] }) => say().then((said) => port.postMessage(said))`)}`
const EVERYONE = `${SAYS}<button id="open" type="button" onclick="window.open(${escapeHtml(JSON.stringify(given(SAYS)))})">Open</button><script>
  const blob = (code) => URL.createObjectURL(new Blob([${JSON.stringify(SAY)} + ';' + code], { type: 'text/javascript' }))
  new Worker(blob('say().then(postMessage)')).onmessage = ({ data }) => note('worker')(data)
  new SharedWorker(blob('onconnect = ({ ports: [port] }) => say().then((said) => port.postMessage(said))')).port.onmessage = ({ data }) => note('sharedWorker')(data)
  navigator.serviceWorker.register(${JSON.stringify(SERVICE_WORKER)})
  navigator.serviceWorker.ready.then(({ active }) => {
    const { port1, port2 } = new MessageChannel()
    port1.onmessage = ({ data }) => note('serviceWorker')(data)
    active.postMessage('say', [port2])
  })
  addEventListener('message', ({ data }) => note('frame')(data))
  const frame = document.createElement('iframe')
  frame.src = 'http://localhost:' + location.port + ${JSON.stringify(given(FRAME))}
  document.body.append(frame)
</script>`

/** What the scripts of a page have noted. */
const saidIn = <Name extends string>(page: Pick<Page, 'evaluate'>, ...names: Name[]): Promise<Record<Name, Said>> =>
  waitFor(names.join(), () => page.evaluate<Record<Name, Said> | null>(`${JSON.stringify(names)}.every((name) => window.said?.[name]) ? window.said : null`, undefined, { isolatedContext: false }))

interface Told {
  /** Of the first request of the page, of the tab that a click opens and of a tab that the engine opens after both. */
  headers: Record<'page' | 'popup' | 'tab', IncomingHttpHeaders>
  said: Record<'page' | 'worker' | 'sharedWorker' | 'serviceWorker' | 'frame' | 'popup', Said>
}

/** What the site and every part of a page are told. The scripts ask once, at their start. */
async function told(acting: Acting): Promise<Told> {
  const { asked, headers } = acting.site
  /** The headers of the first page that the site was asked for after this many requests. */
  const headersAfter = (count: number): IncomingHttpHeaders => {
    const at = asked.indexOf('/given', count)
    assert.notEqual(at, -1)
    return Object.fromEntries(Object.entries(headers[at] ?? {}).filter(([name]) => name === 'user-agent' || name.startsWith('sec-ch-')))
  }
  const beforePage = asked.length
  const page = await acting.open(`${given(EVERYONE)}&hints`)
  const said = await saidIn(page, 'page', 'worker', 'sharedWorker', 'serviceWorker', 'frame')
  const beforePopup = asked.length
  await acting.act([click('#open')])
  const opened = await waitFor('the opened tab', () => (acting.page === page ? null : acting.page))
  const { page: popup } = await saidIn(opened, 'page')
  const beforeTab = asked.length
  await acting.open(given('<p>Tab</p>'))
  return {
    headers: { page: headersAfter(beforePage), popup: headersAfter(beforePopup), tab: headersAfter(beforeTab) },
    said: { ...said, popup },
  }
}

test('sites are told the same about the browser as with a window', async (t) => {
  const acting = await start(t, false)
  const shown = await told(acting)
  assert.doesNotMatch(commandLine(acting), /--user-agent/)
  await close(acting)
  await setHeadless(acting, true)
  const windowless = await told(acting)
  assert.deepEqual(await mode(acting), WINDOWLESS)

  assert.match(shown.said.page.userAgent, / Chrome\//)
  assert.notEqual(shown.said.page.hints.architecture, '')
  for (const name of ['sec-ch-ua', 'sec-ch-ua-platform', 'sec-ch-ua-arch', 'sec-ch-ua-bitness', 'sec-ch-ua-full-version-list']) {
    assert.match(shown.headers.popup[name]?.toString() ?? '', /\w/, name)
  }
  assert.deepEqual(windowless.headers.popup, shown.headers.popup)
  assert.deepEqual(windowless.headers.tab, shown.headers.tab)
  for (const name of ['user-agent', 'sec-ch-ua', 'sec-ch-ua-platform']) assert.equal(windowless.headers.page[name], shown.headers.page[name], name)
  assert.equal(windowless.headers.page['user-agent'], shown.said.page.userAgent)
  // A known gap: the library does not reach a shared worker, so the browser leaves its detailed hints empty.
  const { sharedWorker, ...others } = windowless.said
  assert.deepEqual([sharedWorker.userAgent, sharedWorker.hints.architecture], [shown.said.page.userAgent, ''])
  for (const [name, said] of Object.entries(others)) assert.deepEqual(said, shown.said.page, name)
})

test('a frame has the hints of the window wherever it goes', async (t) => {
  const acting = await start(t)
  const page = await acting.open(given(`${SAYS}<iframe id="frame"></iframe>`))
  const { page: expected } = await saidIn(page, 'page')
  const other = acting.site.url.replace('127.0.0.1', 'localhost')
  const log = captureLog(t)
  // Of another site, the same once more, of the site of the page and of another one again.
  for (const [n, origin] of [other, other, acting.site.url, other].entries()) {
    const url = new URL(origin + given(`${SAYS}<p>${n}</p>`)).href
    await page.evaluate(`document.getElementById('frame').src = ${JSON.stringify(url)}`)
    const frame = await waitFor('the frame', () => page.frames().find((one) => one.url() === url))
    // While the frame moves to another process, the library can not reach it for a moment.
    const { page: said } = await waitFor('what the frame says', () => saidIn(frame, 'page').catch((error: Error) => {
      if (!error.message.includes('has been closed')) throw error
      return null
    }))
    assert.deepEqual(said, expected, `move ${n} to ${origin}`)
  }
  assert.doesNotMatch(log(), / warn /)
})

/** The same as `start`, with a driver that has options for tests. */
async function startWith(t: TestContext, options: Partial<ConstructorParameters<typeof WatchedDriver>[0]>): Promise<Acting> {
  const site = await startSite()
  onCleanup(t, () => site.close())
  const dataDir = tempDir(t)
  const driver = new WatchedDriver({ browsersDir: browsers, tmpDir: join(dataDir, 'tmp'), ...options })
  const engine = await new TestEngine(t, driver, dataDir, { limits: TIMES }).start()
  const context = (profileId: string): PatchrightSession['context'] => {
    const session = driver.sessions.get(join(dataDir, 'profiles', profileId))
    assert.ok(session)
    return session.context
  }
  const acting = new Acting(Object.assign(engine, { driver, context }), site, dataDir, await engine.create('work'))
  await setHeadless(acting, true)
  return acting
}

type Launch = BrowserType['launchPersistentContext']

/** Calls the listener after each start of a browser, before the engine has it. */
async function watchLaunches(t: TestContext, listener: (folder: string, options: Parameters<Launch>[1]) => void): Promise<void> {
  const { chromium } = await loadLibrary(browsers)
  const launch = chromium.launchPersistentContext.bind(chromium)
  t.mock.method(chromium, 'launchPersistentContext', async (folder: string, options: Parameters<Launch>[1]) => {
    const context = await launch(folder, options)
    listener(folder, options)
    return context
  })
}

test('when the library can not be changed, pages see the user agent of a window without the detailed hints', async (t) => {
  const userAgents: unknown[] = []
  await watchLaunches(t, (folder, options) => {
    if (folder.includes('/profiles/')) userAgents.push(options && 'userAgent' in options)
  })
  const acting = await startWith(t, { sendReadHints: () => sendReadHints({} as Page) })
  const log = captureLog(t)
  for (let n = 0; n < 2; n++) {
    const { page } = await saidIn(await acting.open(given(SAYS)), 'page')
    assert.match(page.userAgent, / Chrome\//)
    assert.equal(page.hints.architecture, '')
    assert.match(commandLine(acting), / --user-agent=Mozilla/)
    await close(acting)
  }
  assert.deepEqual(userAgents, [false, false])
  assert.deepEqual(log().match(/ warn .*/g), [' warn the browser library is not as expected, pages see the user agent of a window and empty detailed hints'])
})

/** Lets each kind of browser say a brand of its own when it is read. Its user agent stays, so both have the same. */
async function brandReadings(t: TestContext): Promise<void> {
  const { chromium } = await loadLibrary(browsers)
  const launch = chromium.launchPersistentContext.bind(chromium)
  t.mock.method(chromium, 'launchPersistentContext', async (folder: string, options: Parameters<Launch>[1] = {}) => {
    const context = await launch(folder, options)
    const [page] = context.pages()
    if (folder.includes('/profiles/') || !page) return context
    const brands = [{ brand: options.executablePath === undefined ? 'Own' : 'Chrome', version: '1' }]
    const evaluate = page.evaluate.bind(page) as (...args: unknown[]) => Promise<{ hints: object }>
    t.mock.method(page, 'evaluate', async (...args: unknown[]) => {
      const said = await evaluate(...args)
      return { ...said, hints: { ...said.hints, brands, fullVersionList: brands } }
    })
    return context
  })
}

test('two kinds of browser with the same user agent each keep their own brand', async (t) => {
  await brandReadings(t)
  const { chromium } = await loadLibrary(browsers)
  const acting = await startWith(t, { chromePath: chromium.executablePath() })
  const { profile } = (await acting.engine.ok({ type: 'profiles.create', name: 'chrome', browser: 'chrome' })) as { profile: ProfileView }
  await acting.engine.ok({ type: 'profiles.update', profileId: profile.id, headless: true })
  const userAgents = new Set<string>()
  const brandsOf = (said: Record<string, Said>): unknown[] => {
    for (const { userAgent } of Object.values(said)) userAgents.add(userAgent)
    return Object.entries(said).map(([name, { hints }]) => [name, hints.brands, hints.fullVersionList])
  }
  const check = async (profileId: string, brand: string): Promise<void> => {
    const brands = [{ brand, version: '1' }]
    await acting.agent.openTab(profileId, acting.site.url + given(EVERYONE))
    const context = acting.engine.context(profileId)
    const page = context.pages().at(-1)
    assert.ok(page)
    const { page: inPage, frame, worker, serviceWorker } = await saidIn(page, 'page', 'frame', 'worker', 'serviceWorker')
    assert.deepEqual(brandsOf({ inPage, frame, worker, serviceWorker }), ['inPage', 'frame', 'worker', 'serviceWorker'].map((name) => [name, brands, brands]))
    // The tab that was there from the start.
    const first = firstTab(context)
    assert.notEqual(first, page)
    await first.goto(acting.site.url + given(SAYS))
    assert.deepEqual(brandsOf({ first: (await saidIn(first, 'page')).page }), [['first', brands, brands]])
  }
  await check(acting.profileId, 'Own')
  await check(profile.id, 'Chrome')
  // The other kind was read last.
  await check(acting.profileId, 'Own')
  await close(acting)
  await check(acting.profileId, 'Own')
  assert.equal(userAgents.size, 1)
})

test('a profile with a window is sent no user agent, also beside one without', async (t) => {
  const acting = await start(t)
  const before = sentUserAgents()
  await acting.open('/')
  const between = sentUserAgents()
  assert.ok(between > before, 'the profile without a window is sent one')

  const profileId = await acting.engine.create('shown')
  await acting.agent.openTab(profileId, acting.site.url + given(EVERYONE))
  const page = acting.engine.context(profileId).pages().at(-1)
  assert.ok(page)
  await saidIn(page, 'page', 'worker', 'serviceWorker', 'frame')
  const [line = '', ...others] = browsersIn(join(acting.dataDir, 'profiles', profileId))
  assert.deepEqual(others, [])
  assert.match(line, /--user-data-dir=/)
  assert.doesNotMatch(line, /--user-agent| --headless/)
  assert.equal(sentUserAgents(), between)
})

/** Asks for two permissions on a click and writes the clipboard. */
const ASKS = `<button id="ask" type="button">Ask</button><script>
  document.getElementById('ask').onclick = async () => {
    const written = await navigator.clipboard.writeText('x').then(() => 'written', ({ name }) => name)
    const notifications = await Notification.requestPermission()
    const location = await new Promise((resolve) => navigator.geolocation.getCurrentPosition(() => resolve('position'), ({ code }) => resolve(code)))
    window.answers = { written, notifications, location }
  }
</script>`
const permissionsIn = (page: Page): Promise<unknown> =>
  page.evaluate(`Promise.all(['notifications', 'geolocation'].map(async (name) => (await navigator.permissions.query({ name })).state)).then((states) => [...states, Notification.permission])`)
const UNANSWERED = ['prompt', 'prompt', 'default']

test('a page that asks for a permission without a window leaves no answer in the profile', async (t) => {
  const acting = await start(t)
  const log = captureLog(t)
  const ask = async (): Promise<void> => {
    const page = await acting.open(given(ASKS))
    await acting.act([click('#ask')])
    const answers = await waitFor('the answers', () => page.evaluate<object | null>('window.answers ?? null', undefined, { isolatedContext: false }))
    assert.deepEqual(answers, { written: 'written', notifications: 'default', location: 1 })
    assert.deepEqual(await permissionsIn(page), UNANSWERED)
  }
  await ask()
  // The setting outlives the tab.
  assert.equal((await acting.agent.call('DELETE', `/tabs/${acting.tabId}`)).status, 204)
  await ask()
  assert.deepEqual(await mode(acting), WINDOWLESS)
  assert.doesNotMatch(log(), / warn /)

  await close(acting)
  await setHeadless(acting, false)
  const page = await acting.open(given(ASKS))
  assert.deepEqual(await mode(acting), { headless: false, hasWindow: true, isHeadless: false })
  assert.deepEqual(await permissionsIn(page), UNANSWERED)
})

/** Stops the browser that only reads the identity as soon as it runs. It answers nothing and does not end. */
async function hangReading(t: TestContext): Promise<{ isHanging: boolean }> {
  const reading = { isHanging: false }
  await watchLaunches(t, (folder) => {
    if (folder.includes('/profiles/')) return
    const [line = ''] = browsersIn(folder)
    process.kill(Number.parseInt(line, 10), 'SIGSTOP')
    reading.isHanging = true
  })
  return reading
}
const readingsLeft = (acting: Acting): string[] => readdirSync(join(acting.dataDir, 'tmp')).filter((name) => name.startsWith('identity-'))

test('a profile starts although the reading of the identity never ends', async (t) => {
  // The start of the browser that is read has to fit in too.
  const identityLimitMs = 8_000
  const reading = await hangReading(t)
  const acting = await startWith(t, { identityLimitMs })
  const log = captureLog(t)
  const started = Date.now()
  const page = await acting.open('/')
  const took = Date.now() - started
  assert.ok(reading.isHanging)
  assert.ok(took >= identityLimitMs && took < identityLimitMs + 8_000, `${took} ms`)
  assert.match(await page.evaluate<string>('navigator.userAgent'), / HeadlessChrome\//)
  assert.deepEqual(log().match(/ warn .*/g), [' warn the user agent of a browser with a window was not read, pages see HeadlessChrome error=Error code=browser_no_answer'])
  assert.deepEqual([browsersIn(acting.dataDir).length, readingsLeft(acting)], [1, []])
  await close(acting)
  assert.deepEqual(browsersIn(acting.dataDir), [])
})

test('a stop of the engine also ends a reading of the identity that hangs', async (t) => {
  const reading = await hangReading(t)
  const acting = await startActing(t, TIMES, { closeLimitMs: 300 }, browsers)
  await setHeadless(acting, true)
  const launch = t.mock.method(acting.engine.driver, 'launch')
  const opening = acting.agent.openTab(acting.profileId, acting.site.url).catch(() => null)
  await waitFor('the reading to hang', () => reading.isHanging)
  await acting.engine.engine.stop()
  await opening
  // Well before the limit of the reading, which would end it too. On a slow computer this can outlast the stop.
  assert.ok(await within(Promise.allSettled([launch.mock.calls[0]?.result]), 10_000), 'the start still waits')
  await waitFor('every browser to end', () => browsersIn(acting.dataDir).length === 0)
  assert.deepEqual(readingsLeft(acting), [])
})

test('a browser that does not say what it is starts all the same and is asked again at the next start', async (t) => {
  const { chromium } = await loadLibrary(browsers)
  const launch = chromium.launchPersistentContext.bind(chromium)
  const starts: string[] = []
  let isBroken = true
  t.mock.method(chromium, 'launchPersistentContext', async (folder: string, options: Parameters<typeof launch>[1]) => {
    const context = await launch(folder, options)
    const isProfile = folder.includes('/profiles/')
    starts.push(isProfile ? 'profile' : 'identity')
    if (!isProfile && isBroken) t.mock.method(context, 'pages', () => assert.fail('broken'))
    return context
  })
  const acting = await start(t, false)
  const log = captureLog(t)
  const userAgent = async (): Promise<string> => (await acting.open('/')).evaluate<string>('navigator.userAgent')
  /** The starts of browsers for one call. */
  const startsNow = (): string[] => starts.splice(0)

  // With a window nobody asks.
  assert.match(await userAgent(), / Chrome\//)
  assert.deepEqual(startsNow(), ['profile'])
  assert.doesNotMatch(log(), / warn /)

  await setHeadless(acting, true)
  await close(acting)
  assert.match(await userAgent(), / HeadlessChrome\//)
  assert.deepEqual(startsNow(), ['identity', 'profile'])
  assert.match(log(), /warn the user agent of a browser with a window was not read, pages see HeadlessChrome error=AssertionError/)
  // The one that failed has ended and left no folder.
  assert.equal(browsersIn(acting.dataDir).length, 1)
  assert.ok(readdirSync(join(acting.dataDir, 'tmp')).every((name) => !name.startsWith('identity-')))

  isBroken = false
  await close(acting)
  assert.match(await userAgent(), / Chrome\//)
  assert.deepEqual(startsNow(), ['identity', 'profile'])
  await close(acting)
  assert.match(await userAgent(), / Chrome\//)
  assert.deepEqual(startsNow(), ['profile'])
  assert.ok(readdirSync(join(acting.dataDir, 'tmp')).every((name) => !name.startsWith('identity-')))
})
