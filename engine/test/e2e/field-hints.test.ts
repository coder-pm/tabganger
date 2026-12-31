// Where a browser asks what the fields of a page are for. A server of the test takes the place of the usual address.
import { BROWSERS_DIR } from '../helpers/environment.ts'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import type { BrowserType } from 'patchright'
import { chromePath } from '../../src/browser/patchright.ts'
import type { BrowserKind } from '../../src/profiles.ts'
import type { ProfileView } from '../../src/protocol.ts'
import { Acting } from '../helpers/acting.ts'
import { onCleanup, setEnvironment, tempDir } from '../helpers/cleanup.ts'
import type { WatchedDriver } from '../helpers/in-process.ts'
import { startLiveEngine } from '../helpers/in-process.ts'
import { loadLibrary } from '../helpers/library.ts'
import { waitFor } from '../helpers/wait.ts'
import { startSite } from '../site/server.ts'

/** `1` stands for the usual place of Google Chrome. Any other value is the path of its file. */
const { TABGANGER_TEST_CHROME } = process.env
const NO_CHROME = !TABGANGER_TEST_CHROME && 'set TABGANGER_TEST_CHROME=1 to run it in the installed Google Chrome'

/** Far more than a browser needs, which asks while the page still loads. */
const ASK_LIMIT_MS = 60_000

/** A page with a form that has fields. */
const FORM_PAGE = '/submit/kinds'

type DriverOptions = Partial<ConstructorParameters<typeof WatchedDriver>[0]>

interface StartOptions {
  headless: boolean
  browser?: BrowserKind
}

/** An agent with a profile of this kind. */
async function start(t: TestContext, options: DriverOptions, { headless, browser = 'own' }: StartOptions): Promise<Acting> {
  const site = await startSite()
  onCleanup(t, () => site.close())
  const dataDir = tempDir(t)
  const engine = await startLiveEngine(t, dataDir, { limits: { pace: 0.05, submitMs: 50 } }, BROWSERS_DIR, options)
  const { id } = (await engine.ok({ type: 'profiles.create', name: 'work', browser })).profile as ProfileView
  await engine.ok({ type: 'profiles.update', profileId: id, headless })
  return new Acting(engine, site, dataDir, id)
}

/** Takes the questions of the browser. */
async function listen(t: TestContext): Promise<{ address: string; asked: string[] }> {
  const asked: string[] = []
  const server = createServer((request, response) => {
    asked.push(`${request.method} ${request.url}`)
    response.writeHead(404).end()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  onCleanup(t, () => {
    server.close()
    server.closeAllConnections()
  })
  return { address: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, asked }
}

function realChrome(): string {
  const file = TABGANGER_TEST_CHROME === '1' ? chromePath() : TABGANGER_TEST_CHROME
  assert.ok(file && existsSync(file), `TABGANGER_TEST_CHROME is set and Google Chrome is not at ${file ?? 'a usual place'}`)
  return file
}

// These show that the browser takes the address from the engine and asks there. They do not show that it asks nowhere
// else: a test sees only what arrives at its own server.
for (const { what, headless, browser, skip } of [
  { what: 'with a window', headless: false, browser: 'own', skip: false },
  { what: 'without a window', headless: true, browser: 'own', skip: false },
  { what: 'the installed Google Chrome', headless: false, browser: 'chrome', skip: NO_CHROME },
] as const) {
  test(`the browser asks what a field is at the address that the engine gives it: ${what}`, { skip }, async (t) => {
    const { address, asked } = await listen(t)
    const options: DriverOptions = { autofillServer: address }
    if (browser === 'chrome') {
      options.chromePath = realChrome()
      const home = tempDir(t)
      setEnvironment(t, { HOME: home, CFFIXED_USER_HOME: home, XDG_CONFIG_HOME: home })
    }
    const acting = await start(t, options, { headless, browser })
    await acting.open(FORM_PAGE)
    await waitFor('the question of the browser', () => asked.some((line) => line.startsWith('GET /v1/pages/')), ASK_LIMIT_MS)
  })
}

// The browser that is only asked what it is opens no page with a field, so it asks nothing here. This shows only that it
// is started with the address too.
async function addressesAtStarts(t: TestContext, options: DriverOptions): Promise<Array<[string, string[]]>> {
  const acting = await start(t, options, { headless: true })
  const { chromium } = await loadLibrary()
  type Launch = BrowserType['launchPersistentContext']
  const launch = chromium.launchPersistentContext.bind(chromium)
  const starts: Array<[string, string[]]> = []
  t.mock.method(chromium, 'launchPersistentContext', (folder: string, options: NonNullable<Parameters<Launch>[1]> = {}) => {
    const addresses = (options.args ?? []).filter((arg) => arg.startsWith('--autofill-server-url='))
    starts.push([folder.includes('/profiles/') ? 'profile' : 'identity', addresses])
    return launch(folder, options)
  })
  await acting.open('/')
  return starts
}

test('the short start that asks a browser what it is gets the address too', async (t) => {
  const autofillServer = 'http://127.0.0.1:9/named/'
  const given = [`--autofill-server-url=${autofillServer}`]
  assert.deepEqual(await addressesAtStarts(t, { autofillServer }), [['identity', given], ['profile', given]])
})

// The browser refuses to connect to this port by itself.
test('a browser that is given no address is started with one on this computer that it does not connect to', async (t) => {
  const own = ['--autofill-server-url=http://127.0.0.1:9/']
  assert.deepEqual(await addressesAtStarts(t, {}), [['identity', own], ['profile', own]])
})

// Nothing listens at the usual address of the engine, so this can only show that a form works while the browser gets no
// answer. It can not show where the browser asked.
for (const headless of [false, true]) {
  test(`a form is filled in and sent when nobody answers what its fields are: ${headless ? 'without' : 'with'} a window`, async (t) => {
    const acting = await start(t, {}, { headless })
    const page = await acting.open(FORM_PAGE)
    const fields = [{ selector: '#name', value: 'Ada' }, { selector: '#notes', value: 'one' }]
    await acting.form({ fields })
    assert.deepEqual([await page.inputValue('#name'), await page.inputValue('#notes')], ['Ada', 'one'])
    const sending = acting.form({ fields, submit: true })
    await acting.answer(await acting.question(), true)
    assert.equal((await sending).submitted, true)
    assert.equal(acting.site.posts.length, 1)
    assert.match(acting.site.posts[0]?.body ?? '', /^name=Ada&notes=one&/)
  })
}
