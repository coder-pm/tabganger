import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { after, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { PatchrightSession } from '../../src/browser/patchright.ts'
import type { Limits } from '../../src/limits.ts'
import type { ProfileView } from '../../src/protocol.ts'
import type { Acting } from '../helpers/acting.ts'
import { startActing } from '../helpers/acting.ts'
import { BROWSERS_DIR } from '../helpers/environment.ts'
import { captureLog } from '../helpers/log.ts'
import { decodePng } from '../helpers/png.ts'
import { playServices, SERVICES } from '../helpers/services.ts'
import type { Page } from '../helpers/user.ts'
import { browsersIn, waitFor } from '../helpers/wait.ts'
import { escapeHtml } from '../site/html.ts'
import { given } from '../site/server.ts'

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
/** A frame of another site is told a moment after its first script. */
const FRAME = `<script>${SAY}
  const tell = async (left) => {
    const said = await say()
    if (said.hints.architecture === '' && left > 0) setTimeout(tell, 50, left - 1)
    else parent.postMessage(said, '*')
  }
  tell(100)
</script>`
const EVERYONE = `${SAYS}<button id="open" type="button" onclick="window.open(${escapeHtml(JSON.stringify(given(SAYS)))})">Open</button><script>
  const blob = (code) => URL.createObjectURL(new Blob([${JSON.stringify(SAY)} + ';' + code], { type: 'text/javascript' }))
  new Worker(blob('say().then(postMessage)')).onmessage = ({ data }) => note('worker')(data)
  new SharedWorker(blob('onconnect = ({ ports: [port] }) => say().then((said) => port.postMessage(said))')).port.onmessage = ({ data }) => note('sharedWorker')(data)
  addEventListener('message', ({ data }) => note('frame')(data))
  const frame = document.createElement('iframe')
  frame.src = 'http://localhost:' + location.port + ${JSON.stringify(given(FRAME))}
  document.body.append(frame)
</script>`

const saidIn = <Name extends string>(page: Page, ...names: Name[]): Promise<Record<Name, Said>> =>
  waitFor(names.join(), () => page.evaluate<Record<Name, Said> | null>(`${JSON.stringify(names)}.every((name) => window.said?.[name]) ? window.said : null`, undefined, { isolatedContext: false }))

/** What the site and every part of a page are told, with the tab that a click opens. */
async function told(acting: Acting): Promise<{ headers: Record<string, unknown>; said: Record<'page' | 'worker' | 'sharedWorker' | 'frame' | 'popup', Said> }> {
  const before = acting.site.asked.length
  const page = await acting.open(given(EVERYONE))
  assert.equal(acting.site.asked[before], '/given')
  const { 'user-agent': userAgent, 'sec-ch-ua': brands, 'sec-ch-ua-platform': platform } = acting.site.headers[before] ?? {}
  const said = await saidIn(page, 'page', 'worker', 'sharedWorker', 'frame')
  await acting.act([click('#open')])
  const opened = await waitFor('the opened tab', () => (acting.page === page ? null : acting.page))
  await saidIn(opened, 'page')
  // Its first script can come before the engine.
  const popup = await waitFor('the hints in the opened tab', async () => {
    const now = await opened.evaluate<Said>(`(async () => { ${SAY}; return say() })()`)
    return now.hints.architecture === '' ? null : now
  })
  return { headers: { userAgent, brands, platform }, said: { ...said, popup } }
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
  assert.deepEqual(windowless.headers, shown.headers)
  assert.equal(windowless.headers.userAgent, shown.said.page.userAgent)
  // A known gap: the engine does not reach a shared worker, so the browser leaves its detailed hints empty.
  const { sharedWorker, ...others } = windowless.said
  assert.deepEqual([sharedWorker.userAgent, sharedWorker.hints.architecture], [shown.said.page.userAgent, ''])
  for (const [name, said] of Object.entries(others)) assert.deepEqual(said, shown.said.page, name)
})

test('a new tab loads nothing before it has the user agent of a window', async (t) => {
  const acting = await start(t)
  await acting.open('/')
  // The browser takes its time for it.
  const context = acting.engine.context(acting.profileId)
  const newSession = context.newCDPSession.bind(context)
  t.mock.method(context, 'newCDPSession', async (target: Parameters<typeof newSession>[0]) => {
    const session = await newSession(target)
    const send = session.send.bind(session) as (method: string, params?: object) => Promise<unknown>
    return Object.assign(session, {
      send: async (method: string, params?: object) => {
        if (method === 'Emulation.setUserAgentOverride') await sleep(500)
        return send(method, params)
      },
    })
  })
  const { page } = await saidIn(await acting.open(given(SAYS)), 'page')
  assert.notEqual(page.hints.architecture, '')
})

test('a frame has the hints of the window wherever it goes', async (t) => {
  const acting = await start(t)
  const page = await acting.open(given(`${SAYS}<iframe id="frame"></iframe>`))
  const { page: expected } = await saidIn(page, 'page')
  const other = acting.site.url.replace('127.0.0.1', 'localhost')
  const sessions = t.mock.method(acting.engine.context(acting.profileId), 'newCDPSession')
  const log = captureLog(t)
  // Of another site, the same once more, of the site of the page and of another one again.
  for (const [origin, asks] of [[other, 1], [other, 0], [acting.site.url, 1], [other, 1]] as const) {
    const before = sessions.mock.callCount()
    const path = given(`<p>${before}</p>`)
    await page.evaluate(`document.getElementById('frame').src = ${JSON.stringify(origin + path)}`)
    const frame = await waitFor('the frame', () => page.frames().find((one) => one.url() === origin + path))
    const hints = await waitFor('the hints of the frame', async () => {
      const now = await frame.evaluate<Said>(`(async () => { ${SAY}; return say() })()`)
      return now.hints.architecture === '' ? null : now.hints
    })
    assert.deepEqual(hints, expected.hints)
    assert.equal(sessions.mock.callCount() - before, asks, `${origin} after ${before}`)
  }
  assert.doesNotMatch(log(), / warn /)
})

test('a browser that does not say what it is starts all the same and is asked again at the next start', async (t) => {
  const { chromium } = await import('patchright')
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
