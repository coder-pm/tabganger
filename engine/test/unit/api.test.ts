import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import fs, { open, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { connect, createServer, Server } from 'node:net'
import type { AddressInfo } from 'node:net'
import { basename, join } from 'node:path'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import Fastify from 'fastify'
import { ApiError, EndedError } from '../../src/api/errors.ts'
import type { ApiHost } from '../../src/api/routes.ts'
import { addRoutes } from '../../src/api/routes.ts'
import { ApiServer } from '../../src/api/server.ts'
import type { EngineConfig } from '../../src/engine.ts'
import { EngineError } from '../../src/errors.ts'
import { DEFAULT_LIMITS } from '../../src/limits.ts'
import type { ApprovalRequest, EngineMessage } from '../../src/protocol.ts'
import { parseCommand } from '../../src/protocol.ts'
import type { Answer } from '../helpers/api.ts'
import { Agent, assertError, MAY_HAVE_SENT, rawRequest, sendRaw } from '../helpers/api.ts'
import { onCleanup, tempDir } from '../helpers/cleanup.ts'
import { TOKEN } from '../helpers/environment.ts'
import { FakeDriver, fakePage } from '../helpers/fake-driver.ts'
import { TestEngine } from '../helpers/in-process.ts'
import { captureLog } from '../helpers/log.ts'
import { pickPort } from '../helpers/ports.ts'
import { waitFor } from '../helpers/wait.ts'

const NEW_TOKEN = 'new-token-9876543210-9876543210-9876543210'

interface Setup {
  engine: TestEngine
  agent: Agent
  driver: FakeDriver
}

async function setup(t: TestContext, config: Partial<EngineConfig> = {}): Promise<Setup> {
  const driver = new FakeDriver()
  const engine = await new TestEngine(t, driver, tempDir(t), config).start()
  return { engine, driver, agent: new Agent(engine.state.api.port) }
}

/** The API alone. Every call of a tab or a capture goes to `work` with its name and what it was handed. */
async function serve(t: TestContext, work: (name: string, args: unknown[]) => Promise<unknown> = () => Promise.resolve(), limits = DEFAULT_LIMITS): Promise<{ api: ApiServer; agent: Agent }> {
  const names = ['open', 'navigate', 'content', 'act', 'form', 'list', 'captureTab', 'captureUrl']
  const tabs = Object.fromEntries(names.map((name) => [name, (...args: unknown[]) => work(name, args)]))
  const host = { ...tabs, tabs, limits, status: () => ({}), findProfile: (name: string) => name, defaultProfile: () => 'default' }
  const api = new ApiServer({ host: host as unknown as ApiHost, token: () => TOKEN, port: 0, limits })
  await api.listen(0)
  onCleanup(t, () => api.close())
  return { api, agent: new Agent(api.view.port) }
}

const answers = (port: number): Promise<boolean> => new Agent(port).call('GET', '/status').then(() => true, () => false)
const never = (): Promise<never> => new Promise(() => {})
const WAIT = { actions: [{ type: 'wait', ms: 1 }] }

const tokenChanged = (): EndedError => new EndedError('token_changed', 'unauthorized', 'The token for 127.0.0.1 was changed after 1.5 seconds. Nothing was sent. Try again.')
const engineStops = (): EndedError => new EndedError('shutdown', 'shutting_down', 'The engine stops. Start it again.')

type Closed = Extract<EngineMessage, { type: 'approval.closed' }>

function closed(engine: TestEngine): Array<Omit<Closed, 'type'>> {
  return engine.messages
    .filter((message) => message.type === 'approval.closed')
    .map(({ requestId, reason }) => ({ requestId, reason }))
}

async function nextQuestion(engine: TestEngine, count = 1): Promise<ApprovalRequest> {
  const questions = await waitFor('a question', () => {
    const all = engine.messages.filter((message) => message.type === 'approval.request')
    return all.length >= count ? all : null
  })
  const last = questions.at(-1)
  assert.ok(last)
  const { requestId, kind, profileId, profileName, url, expiresAt, summary } = last
  return { requestId, kind, profileId, profileName, url, expiresAt, summary }
}

// Status and profiles

test('the status counts profiles and shows the browser', async (t) => {
  const { engine, agent } = await setup(t)
  await engine.create('work')
  assert.deepEqual((await agent.call('GET', '/status')).body, {
    state: 'running',
    version: '0.1.0',
    browser: { status: 'ready', progress: null },
    profiles: 1,
    tabs: 0,
    attention: [],
  })
})

test('a profile made through the API is in the list and in the state of the app', async (t) => {
  const { engine, agent } = await setup(t)
  const answer = await agent.call('POST', '/profiles', { body: { name: ' work ' } })
  assert.equal(answer.status, 201)
  const { profile } = answer.body as { profile: Record<string, unknown> }
  assert.deepEqual(Object.keys(profile).sort(), ['askBeforeSubmit', 'browser', 'createdAt', 'hasWindow', 'headless', 'id', 'name', 'status'])
  assert.deepEqual([profile.name, profile.askBeforeSubmit, profile.headless, profile.hasWindow, profile.status], ['work', true, false, false, 'stopped'])
  assert.equal(profile.browser, 'own')
  assert.deepEqual((await agent.call('GET', '/profiles')).body, { profiles: [profile] })
  assert.deepEqual(engine.state.profiles, [{ ...profile, pid: null }])
  await agent.fails(400, 'name_invalid', 'POST', '/profiles', { body: { name: '' } })
  await agent.fails(409, 'name_taken', 'POST', '/profiles', { body: { name: 'WORK' } })
})

test('the list shows the kind of browser, which stays when the settings change', async (t) => {
  const { engine, agent } = await setup(t)
  const { profile } = (await engine.ok({ type: 'profiles.create', name: 'work', browser: 'chrome' })) as { profile: { id: string } }
  await engine.create('lab-a')
  const kinds = async (): Promise<unknown> =>
    ((await agent.call('GET', '/profiles')).body as { profiles: Array<Record<string, unknown>> }).profiles.map(({ name, browser, headless }) => [name, browser, headless])
  assert.deepEqual(await kinds(), [['work', 'chrome', false], ['lab-a', 'own', false]])
  // As a line from the app comes in, with a field that this command does not have.
  const parsed = parseCommand(JSON.stringify({ type: 'profiles.update', id: '1', profileId: profile.id, headless: true, browser: 'own' }))
  assert.ok(parsed.kind === 'command')
  await engine.ok(parsed.command)
  // The same past the check of the line.
  await engine.ok({ type: 'profiles.update', profileId: profile.id, askBeforeSubmit: false, ...{ browser: 'own' } })
  assert.deepEqual(await kinds(), [['work', 'chrome', true], ['lab-a', 'own', false]])
})

test('a profile is found by its id and by every way to write its name', async (t) => {
  const { engine, agent } = await setup(t)
  const id = await engine.create('Café / lab')
  for (const key of [id, 'Café / lab', 'CAFÉ / LAB', 'Cafe\u0301 / lab']) {
    assert.deepEqual(await agent.tabs(encodeURIComponent(key)), [], key)
  }
  await engine.create('\u{1f600}'.repeat(64))
  assert.deepEqual(await agent.tabs(encodeURIComponent('\u{1f600}'.repeat(64))), [])
  for (const key of ['Cafe', 'p_aaaaaaaaaaaa', id.toUpperCase()]) {
    await agent.fails(404, 'profile_not_found', 'GET', `/profiles/${encodeURIComponent(key)}/tabs`)
  }
})

test('agents can not create a profile over the limit and the user can', async (t) => {
  const { engine, agent } = await setup(t, { limits: { profiles: 2 } })
  await engine.create('work')
  const create = (name: string) => agent.call('POST', '/profiles', { body: { name } })
  assert.equal((await create('lab-a')).status, 201)
  await agent.fails(429, 'too_many_profiles', 'POST', '/profiles', { body: { name: 'lab-b' } })
  assert.equal(engine.state.profiles.length, 2)
  const profileId = await engine.create('lab-b')
  await engine.ok({ type: 'profiles.delete', profileId })
  await agent.fails(429, 'too_many_profiles', 'POST', '/profiles', { body: { name: 'lab-b' } })
})

test('a profile that is being deleted is not listed, not found and not counted', async (t) => {
  const { engine, agent, driver } = await setup(t)
  const profileId = await engine.create('work')
  await engine.ok({ type: 'profile.open', profileId })
  const [session] = driver.sessions
  assert.ok(session)
  session.stuck = true
  const deleting = engine.ok({ type: 'profiles.delete', profileId })
  await waitFor('the delete to start', () => session.closes === 1)
  assert.equal(engine.profile(profileId)?.status, 'deleting')
  assert.deepEqual((await agent.call('GET', '/profiles')).body, { profiles: [] })
  assert.equal(((await agent.call('GET', '/status')).body as { profiles: number }).profiles, 0)
  await agent.fails(404, 'profile_not_found', 'GET', `/profiles/${profileId}/tabs`)
  session.end()
  await deleting
})

// Schemas

test('a body of 1 MB passes and one byte more is too large', async (t) => {
  const { agent } = await setup(t)
  const bodyOf = (bytes: number): string => `{"name":"${'x'.repeat(bytes - 11)}"}`
  assert.equal(bodyOf(1_048_576).length, 1_048_576)
  await agent.fails(400, 'name_invalid', 'POST', '/profiles', { text: bodyOf(1_048_576) })
  await agent.fails(413, 'too_large', 'POST', '/profiles', { text: bodyOf(1_048_577) })
})

test('the limits are the ones in the documentation', () => {
  const text = readFileSync(join(import.meta.dirname, '../../../docs/api.md'), 'utf8')
  const number = (pattern: RegExp): number => {
    const found = [...text.matchAll(pattern)].map((match) => Number(match[1]?.replaceAll(',', '')))
    // The page may name a number more than once, but only one number.
    assert.equal(new Set(found).size, 1, `${pattern}: ${found.join()}`)
    return found[0] ?? NaN
  }
  assert.deepEqual(
    {
      profiles: number(/there are (\d+) profiles/gi),
      tabsPerProfile: number(/(?:holds|has) (\d+) tabs/g),
      idleTabMs: number(/closes after (\d+) minutes without a call/g) * 60_000,
      approvalMs: number(/(?:answer after|answer in) (\d+) seconds/g) * 1_000,
      maxApprovalMs: number(/`approvalTimeoutMs` is a whole number from 1000 to (\d+)/g),
      denialMs: number(/`approval_denied` for (\d+) seconds/g) * 1_000,
      navigationMs: number(/from 1 to 300000\. The default is (\d+)\.\n/g),
      captureMs: number(/from 1 to 300000\. The default is (\d+)\. It covers/g),
      actionMs: number(/a list of actions has (\d+) seconds/g) * 1_000,
      actionsPerCall: number(/holds (\d+) actions at most/g),
      fieldsPerForm: number(/`fields` holds 1 to (\d+) entries/g),
      textLength: number(/main frame\. It is cut after ([\d,]+) characters/g),
      waitMs: number(/`ms` is a whole number from 0 to (\d+)/g),
      uploadBytes: number(/regular file of (\d+) MB at most/g) * 1024 * 1024,
      uploadCheckMs: number(/looks through its data folder for up to (\d+) seconds/g) * 1_000,
      uploadCheckEntries: number(/seconds and ([\d,]+) entries/g),
      readyMs: number(/waits up to (\d+) seconds for its element/g) * 1_000,
      drawnMs: number(/and for (\d+) seconds at most/g) * 1_000,
      arriveMs: number(/waits up to (\d+) seconds for a page or a tab/g) * 1_000,
      stayMs: number(/arrives more than (\d+) seconds after the call has ended/g) * 1_000,
      maxJobMs: number(/`timeoutMs` is a whole number from 1 to (\d+)/g),
      maxChallengeMs: number(/`challengeTimeoutMs` is a whole number from 0 to (\d+)/g),
      challengeMs: number(/from 0 to 600000\. The default is (\d+)/g),
      challengeGraceMs: number(/waits up to (\d+) seconds for it to pass/g) * 1_000,
      challengeLateLookMs: number(/looks every (\d+) seconds/g) * 1_000,
      challengeLateMs: number(/for another (\d+) minutes/g) * 60_000,
      activityMaxBytes: number(/larger than (\d+) MB before a new line/g) * 1024 * 1024,
      lazySteps: number(/scrolls (\d+) steps/g),
      lazyMs: number(/steps and (\d+) seconds at most/g) * 1_000,
      settleMs: number(/waits up to (\d+) seconds there/g) * 1_000,
      capturesAtOnce: number(/most (\d+) captures/g),
      maxCaptureWidth: number(/wider than ([\d,]+) CSS pixels/g),
      maxCaptureHeight: number(/PNG ends at ([\d,]+) CSS pixels/g),
      // The page says this one in words.
      pendingMs: DEFAULT_LIMITS.pendingMs,
      // These are inner workings and not on the page.
      challengeLookMs: DEFAULT_LIMITS.challengeLookMs,
      quietMs: DEFAULT_LIMITS.quietMs,
      submitMs: DEFAULT_LIMITS.submitMs,
      sendMs: DEFAULT_LIMITS.sendMs,
      guardLeaseMs: DEFAULT_LIMITS.guardLeaseMs,
      refusedBodyMs: DEFAULT_LIMITS.refusedBodyMs,
      refusedBodyBytes: DEFAULT_LIMITS.refusedBodyBytes,
      sliceHeight: DEFAULT_LIMITS.sliceHeight,
      slicePixels: DEFAULT_LIMITS.slicePixels,
      reactMs: DEFAULT_LIMITS.reactMs,
      spareMs: DEFAULT_LIMITS.spareMs,
      lookMs: DEFAULT_LIMITS.lookMs,
      pace: DEFAULT_LIMITS.pace,
    },
    DEFAULT_LIMITS,
  )
})

test('optional fields that are left out have the values in the documentation', async (t) => {
  let called: unknown[] = []
  const { agent } = await serve(t, (name, args) => {
    called = [name, ...args]
    return Promise.reject(new ApiError('tab_not_found', 'No tab.'))
  })
  const url = 'http://127.0.0.1/'
  const visit = { url, allowLogin: false, timeoutMs: 30_000, challengeMs: 120_000 }
  const work = { timeoutMs: 60_000, challengeMs: 120_000, approvalMs: undefined }
  const fields = [{ ref: 'e1', value: 'x' }]
  const cases: Array<[string, string, object | undefined, unknown[]]> = [
    ['POST', '/profiles/p/tabs', { url }, ['open', 'p', visit]],
    ['POST', '/tabs/t/navigate', { url }, ['navigate', 't', visit]],
    ['GET', '/tabs/t/content', undefined, ['content', 't', 120_000, 'relative']],
    ['POST', '/tabs/t/actions', WAIT, ['act', 't', WAIT.actions, work]],
    ['POST', '/tabs/t/form', { fields }, ['form', 't', { fields, submit: false }, work]],
    ['POST', '/tabs/t/form', { fields, approvalTimeoutMs: 5_000 }, ['form', 't', { fields, submit: false }, { ...work, approvalMs: 5_000 }]],
    ['POST', '/tabs/t/capture', { format: 'png' }, ['captureTab', 't', { format: 'png', fullPage: true }, false, { timeoutMs: 60_000, challengeMs: 120_000 }]],
    ['POST', '/capture', { url, format: 'pdf' }, ['captureUrl', 'default', { ...visit, timeoutMs: 60_000 }, { format: 'pdf', paper: 'a4', media: 'screen' }, false]],
  ]
  for (const [method, path, body, expected] of cases) {
    await agent.fails(404, 'tab_not_found', method, path, { body })
    // Behind these come the signal of the client and what the call notes.
    assert.deepEqual(called.slice(0, expected.length), expected)
  }
})

test('a body with a wrong or an unknown field is refused and changes nothing', async (t) => {
  const { engine, agent, driver } = await setup(t, { approve: 'allow' })
  const id = await engine.create('work')
  const url = 'http://127.0.0.1/'
  const cases: Array<[string, string, unknown]> = [
    ['POST', '/profiles', { name: 'x', askBeforeSubmit: false }],
    ['POST', '/profiles', { name: 7 }],
    ['POST', '/profiles', {}],
    ['POST', '/profiles', []],
    ['POST', '/profiles', null],
    ['POST', '/profiles', 'x'],
    ['PATCH', `/profiles/${id}`, { askBeforeSubmit: false }],
    ['PATCH', `/profiles/${id}`, { name: 'x', askBeforeSubmit: false }],
    ['PATCH', `/profiles/${id}`, { headless: true }],
    ['PATCH', `/profiles/${id}`, { name: 'x', headless: true }],
    ['DELETE', `/profiles/${id}`, { force: true }],
    ['DELETE', '/tabs/t_example', { force: true }],
    ['POST', `/profiles/${id}/tabs`, {}],
    ['POST', `/profiles/${id}/tabs`, { url: 7 }],
    ['POST', `/profiles/${id}/tabs`, { url: 'file:///etc/passwd' }],
    ['POST', `/profiles/${id}/tabs`, { url, timeoutMs: '7' }],
    ['POST', `/profiles/${id}/tabs`, { url, timeoutMs: 0 }],
    ['POST', `/profiles/${id}/tabs`, { url, timeoutMs: 1.5 }],
    ['POST', `/profiles/${id}/tabs`, { url, timeoutMs: 300_001 }],
    ['POST', `/profiles/${id}/tabs`, { url, allowLogin: 'true' }],
    ['POST', `/profiles/${id}/tabs`, { url, challengeTimeoutMs: 600_001 }],
    ['POST', `/profiles/${id}/tabs`, { url, challengeTimeoutMs: -1 }],
    ['POST', `/profiles/${id}/tabs`, { url, 'secret-marker': 1 }],
    ['POST', '/tabs/t_example/navigate', { url, wait: true }],
    ['POST', '/tabs/t_example/actions', { actions: [{ type: 'upload', ref: 'e1', path: 7 }] }],
    ['POST', '/tabs/t_example/capture', {}],
    ['POST', '/tabs/t_example/capture', { format: 'jpeg' }],
    ['POST', '/tabs/t_example/capture', { format: 'PNG' }],
    ['POST', '/tabs/t_example/capture', { format: 'png', url }],
    ['POST', '/tabs/t_example/capture', { format: 'png', profile: id }],
    ['POST', '/tabs/t_example/capture', { format: 'png', fullPage: 'true' }],
    ['POST', '/tabs/t_example/capture', { format: 'png', save: '/tmp' }],
    ['POST', '/tabs/t_example/capture', { format: 'png', timeoutMs: 300_001 }],
    ['POST', '/tabs/t_example/capture', { format: 'png', paper: 'a4' }],
    ['POST', '/tabs/t_example/capture', { format: 'png', media: 'screen' }],
    ['POST', '/tabs/t_example/capture', { format: 'pdf', fullPage: true }],
    ['POST', '/tabs/t_example/capture', { format: 'pdf', paper: 'a3' }],
    ['POST', '/tabs/t_example/capture', { format: 'pdf', media: 'all' }],
    ['POST', '/capture', { url, profile: id }],
    ['POST', '/capture', { format: 'png', profile: id }],
    ['POST', '/capture', { url: 'file:///etc/passwd', format: 'png', profile: id }],
    ['POST', '/capture', { url, format: 'png', profile: 7 }],
    ['POST', '/capture', { url, format: 'png', profile: id, paper: 'a4' }],
    ['POST', '/capture', { url, format: 'png', profile: id, 'secret-marker': 1 }],
  ]
  for (const [method, path, body] of cases) {
    const { message } = await agent.fails(400, 'bad_request', method, path, { body })
    assert.ok(!message.includes('secret-marker'))
  }
  const wrong = { body: { url, timeoutMs: '7' } }
  const { message } = await agent.fails(400, 'bad_request', 'POST', `/profiles/${id}/tabs`, wrong)
  assert.match(message, /"timeoutMs" must be integer/)
  assert.equal(driver.launches.length, 0)
  assert.deepEqual(engine.state.profiles.map(({ name, askBeforeSubmit }) => [name, askBeforeSubmit]), [['work', true]])
  // The fields a call takes do pass.
  const all = { url, timeoutMs: 300_000, allowLogin: true, challengeTimeoutMs: 600_000 }
  await agent.fails(404, 'tab_not_found', 'POST', '/tabs/t_example/navigate', { body: all })
  for (const fields of [{ format: 'png', fullPage: false }, { format: 'pdf', paper: 'letter', media: 'print' }]) {
    const capture = { ...fields, save: false, timeoutMs: 300_000 }
    await agent.fails(404, 'tab_not_found', 'POST', '/tabs/t_example/capture', { body: capture })
    const body = { ...all, ...capture, profile: 'nobody' }
    await agent.fails(404, 'profile_not_found', 'POST', '/capture', { body })
  }
})

test('no call takes a setting of the user', async (t) => {
  const { engine, agent } = await setup(t, { approve: 'allow' })
  const id = await engine.create('work')
  const url = 'http://127.0.0.1/'
  /** Every call of the API with a body that it takes. */
  const calls: Array<[string, string, object?]> = [
    ['GET', '/status'],
    ['GET', '/profiles'],
    ['POST', '/profiles', { name: 'x' }],
    ['PATCH', '/profiles/:id', { name: 'x' }],
    ['DELETE', '/profiles/:id', {}],
    ['GET', '/profiles/:id/tabs'],
    ['POST', '/profiles/:id/tabs', { url }],
    ['DELETE', '/tabs/:id', {}],
    ['GET', '/tabs/:id/content'],
    ['POST', '/tabs/:id/navigate', { url }],
    ['POST', '/tabs/:id/actions', WAIT],
    ['POST', '/tabs/:id/form', { fields: [{ ref: 'e1', value: 'x' }] }],
    ['POST', '/tabs/:id/capture', { format: 'png' }],
    ['POST', '/capture', { url, format: 'png', profile: id }],
  ]
  // A call that is added later has to be in the list.
  const routes: string[] = []
  const server = Fastify({ exposeHeadRoutes: false })
  server.addHook('onRoute', ({ method, url }) => void routes.push(...[method].flat().map((one) => `${one} ${url}`)))
  addRoutes(server, { limits: DEFAULT_LIMITS } as unknown as ApiHost)
  assert.deepEqual(routes.sort(), calls.map(([method, route]) => `${method} ${route}`).sort())
  // The server itself adds no other call.
  const text = readFileSync(join(import.meta.dirname, '../../src/api/server.ts'), 'utf8')
  assert.equal(text.split('addRoutes(').length, 2)
  assert.equal(text.match(/(?<!Promise)\.(get|post|put|patch|route|all)\(.*/g), null)

  const pathOf = (route: string): string => route.replace(':id', route.startsWith('/tabs') ? 't_example' : id)
  const settings = { askBeforeSubmit: false, headless: true, browser: 'chrome', token: 'x'.repeat(40), port: 7718, defaultProfile: id, captureDir: '/tmp' }
  for (const [method, route, body] of calls) {
    const path = pathOf(route)
    if (method === 'GET') {
      const answer = await agent.call(method, path)
      assert.equal(answer.status, route.startsWith('/tabs') ? 404 : 200, path)
      assert.ok(!JSON.stringify([...answer.headers, answer.body]).includes(TOKEN), path)
      continue
    }
    for (const [name, value] of Object.entries(settings)) {
      const { message } = await agent.fails(400, 'bad_request', method, path, { body: { ...body, [name]: value } })
      assert.match(message, /a field this call does not take/, `${method} ${path} ${name}`)
    }
  }
  assert.deepEqual(engine.state.profiles.map(({ name, askBeforeSubmit, headless, browser }) => [name, askBeforeSubmit, headless, browser]), [['work', true, false, 'own']])
})

test('a wrong form is refused with the position of its field', async (t) => {
  const { agent } = await setup(t)
  const good = { ref: 'e1', value: 'x' }
  const cases: Array<[object, RegExp, number?]> = [
    [{}, /"fields" is missing/],
    [{ fields: [] }, /fewer than 1/],
    [{ fields: Array(101).fill(good) }, /more than 100/],
    [{ fields: [good, 'secret-marker'] }, /must be a JSON object/, 1],
    [{ fields: [good, { ref: 'e1' }] }, /"value" is missing/, 1],
    [{ fields: [good, { ref: 'e1', value: 7 }] }, /"value" must be string,boolean/, 1],
    [{ fields: [good, { ...good, 'secret-marker': 1 }] }, /a field this call does not take/, 1],
    [{ fields: [good, { value: 'x' }] }, /either "ref" or "selector"/, 1],
    [{ fields: [good], submit: 'yes' }, /"submit" must be boolean,object/],
    [{ fields: [good], submit: {} }, /button in "submit"/],
    [{ fields: [good], submit: { ref: 'e1', 'secret-marker': 1 } }, /a field this call does not take/],
  ]
  for (const [body, reason, position] of cases) {
    const { message, index } = await agent.fails(400, 'bad_request', 'POST', '/tabs/t_example/form', { body })
    const what = JSON.stringify(body).slice(0, 200)
    assert.match(message, reason, what)
    assert.equal(index, position, what)
    assert.ok(!message.includes('secret-marker'))
  }
  await agent.fails(404, 'tab_not_found', 'POST', '/tabs/t_example/form', { body: { fields: Array(100).fill(good), submit: { ref: 'e1' } } })
})

test('the time for questions and the values of a query are checked', async (t) => {
  const { agent } = await setup(t)
  const calls: Array<[string, object]> = [
    ['/tabs/t_example/actions', { actions: [{ type: 'wait', ms: 1 }] }],
    ['/tabs/t_example/form', { fields: [{ selector: '#x', value: 'x' }] }],
  ]
  for (const [path, body] of calls) {
    for (const approvalTimeoutMs of [999, 1_500_001, 1_000.5, '1000']) {
      const { message } = await agent.fails(400, 'bad_request', 'POST', path, { body: { ...body, approvalTimeoutMs } })
      assert.match(message, /approvalTimeoutMs/)
    }
    for (const approvalTimeoutMs of [1_000, 1_500_000]) await agent.fails(404, 'tab_not_found', 'POST', path, { body: { ...body, approvalTimeoutMs } })
  }
  for (const query of ['links=other', 'links=', 'links=FULL', 'links=full&links=full', 'secret-marker=1']) {
    const { message } = await agent.fails(400, 'bad_request', 'GET', `/tabs/t_example/content?${query}`)
    assert.match(message, /^The query has a value/, query)
  }
  for (const time of ['600001', '-1', '1.5', '']) {
    const { message } = await agent.fails(400, 'bad_request', 'GET', `/tabs/t_example/content?challengeTimeoutMs=${time}`)
    assert.match(message, /"challengeTimeoutMs" must be a whole number from 0 to 600000/, time)
  }
  for (const query of ['links=full', 'links=relative', 'challengeTimeoutMs=0', 'challengeTimeoutMs=600000']) {
    await agent.fails(404, 'tab_not_found', 'GET', `/tabs/t_example/content?${query}`)
  }
})

test('a capture that names no profile needs a default one', async (t) => {
  const { engine, agent, driver } = await setup(t)
  const defaultProfile = await engine.create('work')
  const body = { url: 'http://127.0.0.1/', format: 'png' }
  const { message } = await agent.fails(400, 'bad_request', 'POST', '/capture', { body })
  assert.match(message, /"profile".* default/)
  assert.equal(driver.launches.length, 0)
  await engine.ok({ type: 'settings.update', defaultProfile })
  // The fake browser has no tabs, so this is as far as it gets.
  await agent.fails(502, 'browser_launch_failed', 'POST', '/capture', { body })
  assert.equal(basename(driver.launches[0]?.userDataDir ?? ''), defaultProfile)
})

test('a capture folder that can not be used is refused before the work and without its path', async (t) => {
  const { engine, agent, driver } = await setup(t)
  const profile = await engine.create('work')
  const file = join(tempDir(t), 'secret-marker')
  writeFileSync(file, '')
  const locked = tempDir(t)
  chmodSync(locked, 0o500)
  const body = { url: 'http://127.0.0.1/', format: 'png', profile, save: true }
  for (const captureDir of ['secret-marker', file, join(file, 'folder'), locked]) {
    await engine.ok({ type: 'settings.update', captureDir })
    const { message } = await agent.fails(400, 'bad_request', 'POST', '/capture', { body })
    assert.ok(!message.includes('secret-marker'), message)
  }
  assert.equal(driver.launches.length, 0)
})

test('a capture folder inside the data folder is refused, also behind a link', async (t) => {
  const dataDir = tempDir(t)
  const driver = new FakeDriver()
  const engine = await new TestEngine(t, driver, dataDir).start()
  const agent = new Agent(engine.state.api.port)
  const elsewhere = tempDir(t)
  symlinkSync(dataDir, join(elsewhere, 'link'))
  for (const captureDir of [dataDir, join(dataDir, 'captures'), join(elsewhere, 'link', 'captures')]) {
    const message = await engine.fails({ type: 'settings.update', captureDir, token: NEW_TOKEN }, 'bad_request')
    assert.ok(!message.includes(dataDir))
  }
  // Nothing of the refused updates counts.
  const profile = await engine.create('work')
  assert.equal((await agent.call('GET', '/status')).status, 200)

  // The folder turns into a link after it was accepted.
  const captureDir = join(elsewhere, 'captures')
  await engine.ok({ type: 'settings.update', captureDir })
  symlinkSync(join(dataDir, 'profiles'), captureDir)
  const body = { url: 'http://127.0.0.1/', format: 'png', profile, save: true }
  const { message } = await agent.fails(400, 'bad_request', 'POST', '/capture', { body })
  assert.match(message, /inside the data folder/)
  assert.ok(!message.includes(dataDir))
  assert.equal(driver.launches.length, 0)
})

test('a tab in a profile whose browser is missing or does not start', async (t) => {
  const { engine, agent, driver } = await setup(t)
  const id = await engine.create('work')
  const body = { url: 'http://127.0.0.1/' }
  driver.beforeLaunch = () => Promise.reject(new Error('secret-marker'))
  await agent.fails(502, 'browser_launch_failed', 'POST', `/profiles/${id}/tabs`, { body })
  driver.installed = false
  await agent.fails(503, 'browser_missing', 'POST', `/profiles/${id}/tabs`, { body })
  await agent.fails(503, 'browser_missing', 'POST', '/profiles/work/tabs', { body })
})

test('calls that have ended open no more tabs and do not hold up the user', async (t) => {
  const { engine, agent, driver } = await setup(t)
  const profileId = await engine.create('work')
  await engine.ok({ type: 'profile.open', profileId })
  const [session] = driver.sessions
  assert.ok(session)
  const arrival = Promise.withResolvers<ReturnType<typeof fakePage>>()
  session.newTab = () => arrival.promise
  const open = (timeoutMs: number) => agent.call('POST', '/profiles/work/tabs', { body: { url: 'http://127.0.0.1/', timeoutMs } })

  // The first one is at the browser when its time is up. The others wait for it.
  const first = open(100)
  await waitFor('the first tab', () => session.opened === 1)
  const answers = await Promise.all([first, ...Array.from({ length: 40 }, () => open(1))])
  // Each counts until its opening is over, so the backlog has a limit.
  const count = (status: number): number => answers.filter((answer) => answer.status === status).length
  assert.deepEqual([count(504), count(429)], [20, 21])
  await agent.fails(429, 'too_many_tabs', 'POST', '/profiles/work/tabs', { body: { url: 'http://127.0.0.1/' } })
  assert.equal(session.opened, 1)

  arrival.resolve(fakePage())
  await waitFor('the late tab to close', () => session.closed === 1)
  assert.equal((await open(5_000)).status, 201)
  assert.equal(session.opened, 2)
  const started = Date.now()
  await engine.ok({ type: 'profile.close', profileId })
  assert.ok(Date.now() - started < 500)
  assert.deepEqual([session.opened, session.closed], [2, 1])
})

test('calls that have ended do not start the browser', async (t) => {
  const { engine, agent, driver } = await setup(t)
  await engine.create('work')
  const open = (timeoutMs: number) => agent.call('POST', '/profiles/work/tabs', { body: { url: 'http://127.0.0.1/', timeoutMs } })
  const short = async (): Promise<number[]> => (await Promise.all([open(1), open(1), open(1)])).map(({ status }) => status)
  assert.deepEqual(await short(), [504, 504, 504])
  await sleep(100)
  assert.equal(driver.launches.length, 0)

  // The same behind a launch that fails later.
  const launch = Promise.withResolvers<void>()
  driver.beforeLaunch = () => launch.promise
  const failing = open(5_000)
  await waitFor('the launch', () => driver.launches.length === 1)
  assert.deepEqual(await short(), [504, 504, 504])
  launch.reject(new Error('failed'))
  assert.equal((await failing).status, 502)
  await sleep(100)
  assert.equal(driver.launches.length, 1)
})

test('a call that ends during the launch opens no tab', async (t) => {
  const { engine, agent, driver } = await setup(t)
  const profileId = await engine.create('work')
  const launch = Promise.withResolvers<void>()
  driver.beforeLaunch = () => launch.promise
  const body = { url: 'http://127.0.0.1/', timeoutMs: 100 }
  await agent.fails(504, 'timeout', 'POST', '/profiles/work/tabs', { body })
  launch.resolve()
  await waitFor('the browser', () => engine.profile(profileId)?.status === 'running')
  await sleep(20)
  assert.equal(driver.sessions[0]?.opened, 0)
})

test('the text of an unknown error reaches neither the agent nor the log', async (t) => {
  const { engine, agent, driver } = await setup(t)
  await engine.create('work')
  const log = captureLog(t)
  const body = { url: 'http://127.0.0.1/' }
  const secret = () => Promise.reject(new Error('http://127.0.0.1/secret-marker'))
  driver.beforeLaunch = secret
  driver.onStatus = secret
  const opened = await agent.fails(500, 'internal', 'POST', '/profiles/work/tabs', { body })
  assert.equal(opened.tabId, undefined)

  // On a tab that stays open the answer names the tab.
  driver.beforeLaunch = () => Promise.resolve()
  const page = fakePage()
  driver.onLaunch = (session) => (session.newTab = () => Promise.resolve(page))
  const { id } = await agent.openTab('work', body.url)
  page.url = () => {
    throw new Error('http://127.0.0.1/secret-marker')
  }
  const moved = await agent.fails(500, 'internal', 'POST', `/tabs/${id}/navigate`, { body })
  assert.equal(moved.tabId, id)
  page.url = () => body.url
  assert.equal((await agent.navigate(id, body.url)).title, 'Fake')
  for (const { message } of [opened, moved]) assert.match(message, /went wrong in the engine/)
  assert.match(log(), /an API call failed/)
  assert.ok(!log().includes('secret-marker'), log())
})

test('an error whose code the API does not have is internal', async (t) => {
  captureLog(t)
  const { agent } = await serve(t, () => Promise.reject(new EngineError('approval_not_found', 'secret-marker')))
  const { message } = await agent.fails(500, 'internal', 'GET', '/profiles/p/tabs')
  assert.match(message, /went wrong in the engine/)
})

test('a page that never holds still is answered with its last known title and status', async (t) => {
  const { engine, agent, driver } = await setup(t)
  await engine.create('work')
  const page = fakePage()
  driver.onLaunch = (session) => (session.newTab = () => Promise.resolve(page))
  const url = 'http://127.0.0.1/'
  const tab = await agent.openTab('work', url)
  assert.deepEqual([tab.title, tab.status], ['Fake', 200])
  page.evaluate = () => Promise.reject(new Error('Execution context was destroyed'))
  assert.deepEqual(await agent.navigate(tab.id, url), tab)
  assert.deepEqual(await agent.tabs('work'), [tab])
  const other = await agent.openTab('work', url)
  assert.deepEqual([other.title, other.status], ['', null])
})

/** A call that the page of its tab never answers. */
async function openCall(t: TestContext): Promise<Setup & { profileId: string; tabId: string; calling: Promise<Answer> }> {
  const all = await setup(t)
  const { engine, agent, driver } = all
  const profileId = await engine.create('work')
  const page = fakePage()
  driver.onLaunch = (session) => (session.newTab = () => Promise.resolve(page))
  const { id: tabId } = await agent.openTab('work', 'http://127.0.0.1/')
  let isHeld = false
  page.goto = () => {
    isHeld = true
    return never()
  }
  const calling = agent.call('POST', `/tabs/${tabId}/navigate`, { body: { url: 'http://127.0.0.1/' } })
  await waitFor('the call', () => isHeld)
  driver.onLaunch = (session) => (session.newTab = () => Promise.resolve(fakePage()))
  return { ...all, profileId, tabId, calling }
}

test('a call that is open when the browser ends by itself says so and a new tab starts the browser again', async (t) => {
  const { agent, driver, tabId, calling } = await openCall(t)
  driver.sessions[0]?.end()
  const answer = await calling
  assertError(answer, 502, 'browser_ended')
  const message = 'The browser of this profile ended while this call was open. Its tabs are gone. Open a new tab, which starts the browser again.'
  assert.deepEqual(answer.body, { error: { code: 'browser_ended', message } })
  await agent.fails(404, 'tab_not_found', 'POST', `/tabs/${tabId}/navigate`, { body: { url: 'http://127.0.0.1/' } })
  await agent.openTab('work', 'http://127.0.0.1/')
  assert.equal(driver.launches.length, 2)
})

test('a call that is open when the engine closes the profile gets the error of a closed tab', async (t) => {
  const { engine, profileId, calling } = await openCall(t)
  await engine.ok({ type: 'profile.close', profileId })
  assertError(await calling, 404, 'tab_not_found')
})

test('a folder that can not be removed is reported without its path', async (t) => {
  const dataDir = tempDir(t)
  const engine = await new TestEngine(t, new FakeDriver(), dataDir, { approve: 'allow' }).start()
  const locked = join(dataDir, 'profiles', await engine.create('work'), 'locked')
  mkdirSync(locked, { recursive: true })
  writeFileSync(join(locked, 'Cookies'), 'x')
  chmodSync(locked, 0o500)
  onCleanup(t, () => chmodSync(locked, 0o700))
  const { message } = await new Agent(engine.state.api.port).fails(500, 'delete_incomplete', 'DELETE', '/profiles/work')
  assert.ok(!message.includes(dataDir) && !message.includes('/'), message)
  assert.deepEqual(engine.state.profiles, [])
})

test('a deleted profile is no longer the default one', async (t) => {
  const { engine, agent } = await setup(t)
  const defaultProfile = await engine.create('work')
  await engine.ok({ type: 'settings.update', defaultProfile })
  await engine.ok({ type: 'profiles.delete', profileId: defaultProfile })
  const { message } = await agent.fails(400, 'bad_request', 'POST', '/capture', { body: { url: 'http://127.0.0.1/', format: 'png' } })
  assert.match(message, /no default profile/)
})

// Approvals

test('a rename happens after the user allowed it', async (t) => {
  const { engine, agent } = await setup(t)
  const profileId = await engine.create('work')
  const calling = agent.call('PATCH', '/profiles/work', { body: { name: ' lab-a ' } })
  const question = await nextQuestion(engine)
  assert.deepEqual(question, {
    requestId: question.requestId,
    kind: 'profile.rename',
    profileId,
    profileName: 'work',
    url: null,
    expiresAt: question.expiresAt,
    summary: { from: 'work', to: 'lab-a' },
  })
  const left = Date.parse(question.expiresAt) - Date.now()
  assert.ok(left > 110_000 && left <= 120_000)
  assert.deepEqual(engine.state.approvals, [question])
  assert.equal(engine.profile(profileId)?.name, 'work')

  await engine.ok({ type: 'approval.resolve', requestId: question.requestId, allow: true })
  const answer = await calling
  assert.equal(answer.status, 200)
  assert.equal((answer.body as { profile: { name: string } }).profile.name, 'lab-a')
  assert.equal(engine.profile(profileId)?.name, 'lab-a')
  assert.deepEqual(engine.state.approvals, [])
  // The app knows its own answer. It gets no message about the end.
  assert.deepEqual(closed(engine), [])
})

test('a delete shows the name and the date and happens after the user allowed it', async (t) => {
  const { engine, agent } = await setup(t)
  const profileId = await engine.create('work')
  const calling = agent.call('DELETE', `/profiles/${profileId}`)
  const { requestId, kind, summary } = await nextQuestion(engine)
  assert.equal(kind, 'profile.delete')
  assert.deepEqual(summary, { name: 'work', createdAt: engine.profile(profileId)?.createdAt })
  await engine.ok({ type: 'approval.resolve', requestId, allow: true })
  const answer = await calling
  assert.deepEqual([answer.status, answer.body], [204, null])
  assert.deepEqual(engine.state.profiles, [])
})

for (const [method, body] of [['PATCH', { name: 'lab-a' }], ['DELETE', undefined]] as const) {
  test(`${method} denied, not answered and answered too late changes nothing`, async (t) => {
    const { engine, agent } = await setup(t, { limits: { approvalMs: 150 } })
    const profileId = await engine.create('work')
    const call = (status: number, code: string) => agent.fails(status, code, method, `/profiles/${profileId}`, { body })

    const denied = call(403, 'approval_denied')
    const first = await nextQuestion(engine)
    await engine.ok({ type: 'approval.resolve', requestId: first.requestId, allow: false })
    await denied
    await engine.fails({ type: 'approval.resolve', requestId: first.requestId, allow: true }, 'approval_not_found')
    assert.deepEqual(closed(engine), [])

    const late = call(408, 'approval_timeout')
    const second = await nextQuestion(engine, 2)
    assert.notEqual(second.requestId, first.requestId)
    await late
    assert.deepEqual(closed(engine), [{ requestId: second.requestId, reason: 'timeout' }])
    assert.deepEqual(engine.state.approvals, [])
    await engine.fails({ type: 'approval.resolve', requestId: second.requestId, allow: true }, 'approval_not_found')

    await sleep(20)
    assert.equal(engine.profile(profileId)?.name, 'work')
  })
}

for (const [method, body] of [['PATCH', { name: 'lab-a' }], ['DELETE', undefined]] as const) {
  test(`${method} allowed at the moment the token changes changes nothing`, async (t) => {
    const { engine, agent } = await setup(t)
    const profileId = await engine.create('work')
    const calling = agent.fails(401, 'unauthorized', method, `/profiles/${profileId}`, { body })
    const { requestId } = await nextQuestion(engine)
    await Promise.all([
      engine.ok({ type: 'approval.resolve', requestId, allow: true }),
      engine.ok({ type: 'settings.update', token: NEW_TOKEN }),
    ])
    await calling
    await sleep(20)
    assert.equal(engine.profile(profileId)?.name, 'work')
  })
}

test('the user is asked one question of a kind about a profile at a time', async (t) => {
  const { engine, agent } = await setup(t)
  const [profileId, other] = [await engine.create('work'), await engine.create('lab-a')]
  const rename = { body: { name: 'home' } }
  const pending = async (): Promise<void> => {
    await agent.fails(409, 'approval_pending', 'PATCH', `/profiles/${profileId}`, rename)
    await agent.fails(409, 'approval_pending', 'DELETE', `/profiles/${profileId}`)
  }
  const denied = [agent.fails(403, 'approval_denied', 'PATCH', `/profiles/${profileId}`, rename)]
  await nextQuestion(engine)
  denied.push(agent.fails(403, 'approval_denied', 'DELETE', `/profiles/${profileId}`))
  await nextQuestion(engine, 2)
  await pending()
  // Another profile has questions of its own.
  denied.push(agent.fails(403, 'approval_denied', 'DELETE', `/profiles/${other}`))
  await nextQuestion(engine, 3)
  await pending()
  assert.equal(engine.state.approvals.length, 3)
  for (const { requestId } of engine.state.approvals) {
    await engine.ok({ type: 'approval.resolve', requestId, allow: false })
  }
  await Promise.all(denied)

  const again = agent.call('DELETE', `/profiles/${profileId}`)
  await engine.ok({ type: 'approval.resolve', requestId: (await nextQuestion(engine, 4)).requestId, allow: true })
  assert.equal((await again).status, 204)
})

test('nobody is asked about a name that can not be used', async (t) => {
  const { engine, agent } = await setup(t)
  const id = await engine.create('work')
  await engine.create('lab-a')
  await agent.fails(400, 'name_invalid', 'PATCH', `/profiles/${id}`, { body: { name: ' ' } })
  await agent.fails(409, 'name_taken', 'PATCH', `/profiles/${id}`, { body: { name: 'LAB-A' } })
  await agent.fails(404, 'profile_not_found', 'PATCH', '/profiles/nobody', { body: { name: 'x' } })
  await agent.fails(404, 'profile_not_found', 'DELETE', '/profiles/nobody')
  assert.ok(!engine.messages.some(({ type }) => type === 'approval.request'))
})

test('a client that goes away takes its question with it', async (t) => {
  const { engine, agent } = await setup(t)
  const profileId = await engine.create('work')
  const client = new AbortController()
  const calling = agent.call('DELETE', `/profiles/${profileId}`, { signal: client.signal })
  const { requestId } = await nextQuestion(engine)
  client.abort()
  await assert.rejects(calling, { name: 'AbortError' })
  await waitFor('the end of the question', () => closed(engine).length > 0)
  assert.deepEqual(closed(engine), [{ requestId, reason: 'client_gone' }])
  assert.deepEqual(engine.state.approvals, [])
  await engine.fails({ type: 'approval.resolve', requestId, allow: true }, 'approval_not_found')
  await sleep(20)
  assert.equal(engine.state.profiles.length, 1)
})

test('a question ends when the user deletes or renames the profile it is about', async (t) => {
  const { engine, agent } = await setup(t)
  const [profileId, other] = [await engine.create('work'), await engine.create('lab-a')]
  const stale = agent.fails(409, 'approval_stale', 'DELETE', `/profiles/${profileId}`)
  const first = await nextQuestion(engine)
  await engine.ok({ type: 'profiles.rename', profileId: other, name: 'lab-b' })
  assert.equal(engine.state.approvals.length, 1)
  await engine.ok({ type: 'profiles.rename', profileId, name: 'home' })
  await stale

  const gone = agent.fails(404, 'profile_not_found', 'DELETE', `/profiles/${profileId}`)
  const second = await nextQuestion(engine, 2)
  assert.equal(second.profileName, 'home')
  await engine.ok({ type: 'profiles.delete', profileId })
  await gone
  assert.deepEqual(closed(engine), [
    { requestId: first.requestId, reason: 'stale' },
    { requestId: second.requestId, reason: 'profile_closed' },
  ])
})

for (const approve of ['allow', 'deny'] as const) {
  test(`with --approve=${approve} nobody is asked`, async (t) => {
    const { engine, agent } = await setup(t, { approve })
    const id = await engine.create('work')
    if (approve === 'deny') {
      await agent.fails(403, 'approval_denied', 'PATCH', `/profiles/${id}`, { body: { name: 'lab-a' } })
      await agent.fails(403, 'approval_denied', 'DELETE', `/profiles/${id}`)
    } else {
      assert.equal((await agent.call('PATCH', `/profiles/${id}`, { body: { name: 'lab-a' } })).status, 200)
      assert.equal((await agent.call('DELETE', `/profiles/${id}`)).status, 204)
    }
    assert.equal(engine.state.profiles.length, approve === 'allow' ? 0 : 1)
    assert.ok(!engine.messages.some(({ type }) => type === 'approval.request'))
  })
}

// Calls that end early

test('a client that goes away ends the work of each call', async (t) => {
  const callers: AbortSignal[] = []
  const { agent } = await serve(t, (_name, args) => {
    callers.push(args.find((value) => value instanceof AbortSignal) as AbortSignal)
    return never()
  })
  const url = 'http://127.0.0.1/'
  for (const [method, path, body] of [
    ['POST', '/profiles/p/tabs', { url }],
    ['POST', '/tabs/t/navigate', { url }],
    ['GET', '/tabs/t/content', undefined],
    ['POST', '/tabs/t/actions', WAIT],
    ['POST', '/tabs/t/form', { fields: [{ ref: 'e1', value: 'x' }] }],
    ['POST', '/tabs/t/capture', { format: 'png' }],
    ['POST', '/capture', { url, format: 'png' }],
  ] as const) {
    const count = callers.length
    const client = new AbortController()
    const calling = agent.call(method, path, { body, signal: client.signal })
    await waitFor(`the call of ${path}`, () => callers.length > count)
    client.abort()
    await assert.rejects(calling, { name: 'AbortError' })
    await waitFor(`the end of ${path}`, () => callers.at(-1)?.aborted, 5_000)
  }
})

test('a file that comes after its client has left is closed', async (t) => {
  const arrival = Promise.withResolvers<unknown>()
  let caller: AbortSignal | undefined
  const { agent } = await serve(t, (_name, args) => {
    caller = args.at(-1) as AbortSignal
    return arrival.promise
  })
  const client = new AbortController()
  const calling = agent.call('POST', '/tabs/t/capture', { body: { format: 'png' }, signal: client.signal })
  await waitFor('the call', () => caller)
  client.abort()
  await assert.rejects(calling, { name: 'AbortError' })
  await waitFor('the end of the call', () => caller?.aborted)
  let closes = 0
  arrival.resolve({ file: { close: () => Promise.resolve(closes++) } })
  await waitFor('the close', () => closes === 1, 5_000)
})

test('a call that is ended says whether it had sent a form and what the page did', async (t) => {
  const happened = { dialogs: [{ type: 'alert', message: 'Careful' }] }
  let isRunning = false
  const { api, agent } = await serve(t, (_name, args) => {
    Object.assign(args.at(-1) as object, { sentForm: () => true, happened: () => happened })
    isRunning = true
    return never()
  })
  const calling = agent.fails(401, 'unauthorized', 'POST', '/tabs/t/actions', { body: WAIT })
  await waitFor('the call', () => isRunning)
  api.endCalls(tokenChanged())
  const failure = await calling
  assert.deepEqual([failure.submitted, failure.happened], [true, happened])
  // A full stop in an address or a number ends no sentence. What comes after the first one could make an agent send the form again.
  assert.equal(
    failure.message,
    'The token for 127.0.0.1 was changed after 1.5 seconds. This call can have sent a form before that. Read the content of the page before you do anything else.',
  )
})

test('a call that is ended says whether it may have sent data in another way', async (t) => {
  let isRunning = false
  const { api, agent } = await serve(t, (_name, args) => {
    Object.assign(args.at(-1) as object, { mayHaveSent: () => true })
    isRunning = true
    return never()
  })
  const calling = agent.fails(401, 'unauthorized', 'POST', '/tabs/t/actions', { body: WAIT })
  await waitFor('the call', () => isRunning)
  api.endCalls(tokenChanged())
  const { submitted, mayHaveSent, message } = await calling
  assert.deepEqual([submitted, mayHaveSent], [undefined, true])
  assert.equal(message, `${tokenChanged().message} ${MAY_HAVE_SENT}`)
})

test('a call that is ended has a moment for its own error', async (t) => {
  const work = Promise.withResolvers<never>()
  let isRunning = false
  const { api, agent } = await serve(t, () => {
    isRunning = true
    return work.promise
  })
  const calling = agent.fails(404, 'tab_not_found', 'POST', '/tabs/t/actions', { body: WAIT })
  await waitFor('the call', () => isRunning)
  api.endCalls(tokenChanged())
  await sleep(100)
  work.reject(new ApiError('tab_not_found', 'No tab.', { index: 0, results: [] }))
  assert.equal((await calling).index, 0)
})

// Token, port and settings

test('a changed token locks the old one out and ends what was asked with it', async (t) => {
  const { engine, agent } = await setup(t)
  const profileId = await engine.create('work')
  const calling = agent.fails(401, 'unauthorized', 'DELETE', `/profiles/${profileId}`)
  const { requestId } = await nextQuestion(engine)
  // The same token again is no change.
  await engine.ok({ type: 'settings.update', token: TOKEN })
  assert.deepEqual(closed(engine), [])

  await engine.ok({ type: 'settings.update', token: NEW_TOKEN })
  await calling
  assert.deepEqual(closed(engine), [{ requestId, reason: 'token_changed' }])
  await engine.fails({ type: 'approval.resolve', requestId, allow: true }, 'approval_not_found')
  await agent.fails(401, 'unauthorized', 'GET', '/status')
  assert.equal((await agent.call('GET', '/status', { token: NEW_TOKEN })).status, 200)
  assert.equal(engine.state.profiles.length, 1)
})

test('a body that arrives after the token was changed is refused', async (t) => {
  const { engine, agent } = await setup(t)
  const body = '{"name":"work"}'
  const socket = connect({ port: agent.port, host: '127.0.0.1' })
  let text = ''
  socket.setEncoding('utf8').on('data', (chunk: string) => (text += chunk))
  const headers = [
    `Host: 127.0.0.1:${agent.port}`,
    `Authorization: Bearer ${TOKEN}`,
    'Content-Type: application/json',
    `Content-Length: ${body.length}`,
  ]
  socket.write(rawRequest('POST /v1/profiles HTTP/1.1', headers, body.slice(0, 5)))
  await sleep(50)
  await engine.ok({ type: 'settings.update', token: NEW_TOKEN })
  socket.write(body.slice(5))
  await new Promise((resolve) => socket.once('close', resolve))
  assert.match(text, /^HTTP\/1\.1 401 /)
  assert.deepEqual(engine.state.profiles, [])
})

test('the API moves to a new port and calls on the old one still get their answer', async (t) => {
  const { engine, agent } = await setup(t)
  const profileId = await engine.create('work')
  const calling = agent.call('PATCH', `/profiles/${profileId}`, { body: { name: 'lab-a' } })
  const { requestId } = await nextQuestion(engine)

  const port = pickPort()
  await engine.ok({ type: 'settings.update', port })
  assert.deepEqual(engine.state.api, { listening: true, port, error: null })
  assert.equal((await new Agent(port).call('GET', '/status')).status, 200)
  await assert.rejects(agent.call('GET', '/status'), { name: 'TypeError' })

  await engine.ok({ type: 'approval.resolve', requestId, allow: true })
  assert.equal((await calling).status, 200)
  // And back, at once.
  await engine.ok({ type: 'settings.update', port: agent.port })
  assert.equal((await agent.call('GET', '/status')).status, 200)
})

/** Another program that holds a port. */
async function holdPort(t: TestContext): Promise<{ other: Server; port: number }> {
  const other = createServer()
  await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve))
  onCleanup(t, () => void other.close())
  return { other, port: (other.address() as AddressInfo).port }
}

test('a move to a port that is taken is refused and the API stays where it was', async (t) => {
  const { engine, agent } = await setup(t)
  const { port } = await holdPort(t)
  const message = await engine.fails({ type: 'settings.update', port }, 'port_in_use')
  assert.equal(message, `Port ${port} is in use by another program. The API is still at port ${agent.port}.`)
  assert.deepEqual(engine.state.api, { listening: true, port: agent.port, error: null })
  assert.equal((await agent.call('GET', '/status')).status, 200)
})

test('a port that the system does not allow is refused with the code of the system', async (t) => {
  const { engine, agent } = await setup(t)
  const port = pickPort()
  const listen = Reflect.get(Server.prototype, 'listen') as (this: Server, ...args: unknown[]) => Server
  // Which ports a program may open differs from system to system.
  const mocked = t.mock.method(Server.prototype, 'listen', function (this: Server, ...args: unknown[]) {
    if ((args[0] as { port?: number } | undefined)?.port !== port) return listen.apply(this, args)
    process.nextTick(() => this.emit('error', Object.assign(new Error('EACCES'), { code: 'EACCES' })))
    return this
  })
  onCleanup(t, () => mocked.mock.restore())
  const message = await engine.fails({ type: 'settings.update', port }, 'port_in_use')
  assert.equal(message, `The system did not let the engine open port ${port} (EACCES). The API is still at port ${agent.port}.`)
  assert.equal((await agent.call('GET', '/status')).status, 200)
})

test('a move that is refused changes no other setting of the same command', async (t) => {
  const { engine, agent, driver } = await setup(t)
  const defaultProfile = await engine.create('work')
  await engine.ok({ type: 'settings.update', defaultProfile })
  const { port } = await holdPort(t)
  // Nothing can be saved in this folder, so a capture tells which one is in use.
  const file = join(tempDir(t), 'file')
  writeFileSync(file, '')
  const others = { token: NEW_TOKEN, captureDir: join(file, 'folder'), defaultProfile: await engine.create('lab-a') }
  await engine.fails({ type: 'settings.update', port, ...others }, 'port_in_use')
  assert.equal((await agent.call('GET', '/status')).status, 200)
  await agent.fails(401, 'unauthorized', 'GET', '/status', { token: NEW_TOKEN })
  // The folder is checked before the launch and the fake browser has no tabs, so this is as far as it gets.
  await agent.fails(502, 'browser_launch_failed', 'POST', '/capture', { body: { url: 'http://127.0.0.1/', format: 'png', save: true } })
  assert.equal(basename(driver.launches[0]?.userDataDir ?? ''), defaultProfile)
})

test('of two commands that set the token at once the later one decides', async (t) => {
  const { engine } = await setup(t)
  const [first, last] = ['a'.repeat(TOKEN.length), 'b'.repeat(TOKEN.length)]
  const port = pickPort()
  // The first one waits for its port, the second one has nothing to wait for.
  await Promise.all([engine.ok({ type: 'settings.update', token: first, port }), engine.ok({ type: 'settings.update', token: last })])
  const moved = new Agent(port)
  assert.equal((await moved.call('GET', '/status', { token: last })).status, 200)
  await moved.fails(401, 'unauthorized', 'GET', '/status', { token: first })
})

test('of two commands with a port the later one decides, also when the first one has a folder to check', async (t) => {
  const { engine } = await setup(t)
  const [first, last] = [pickPort(), pickPort()]
  await Promise.all([
    engine.ok({ type: 'settings.update', captureDir: tempDir(t), port: first }),
    engine.ok({ type: 'settings.update', port: last }),
  ])
  assert.deepEqual(engine.state.api, { listening: true, port: last, error: null })
  assert.deepEqual([await answers(first), await answers(last)], [false, true])
})

test('a folder that does not answer holds up only its own command', async (t) => {
  const { engine, agent } = await setup(t)
  const captureDir = join(tempDir(t), 'captures')
  const { realpath } = fs
  let isAsked = false
  const mocked = t.mock.method(fs, 'realpath', (path: string) => {
    if (path !== captureDir) return realpath(path)
    isAsked = true
    return never()
  })
  syncBuiltinESMExports()
  onCleanup(t, () => {
    mocked.mock.restore()
    syncBuiltinESMExports()
  })
  const answered: string[] = []
  const update = (name: string, fields: { captureDir?: string; token?: string; port?: number }): void =>
    void engine.ok({ type: 'settings.update', ...fields }).then(() => answered.push(name))

  update('folder', { captureDir })
  await waitFor('the check of the folder', () => isAsked)
  update('token', { token: NEW_TOKEN })
  await waitFor('the answer to the token', () => answered.includes('token'))
  await agent.fails(401, 'unauthorized', 'GET', '/status')
  assert.equal((await agent.call('GET', '/status', { token: NEW_TOKEN })).status, 200)

  const port = pickPort()
  update('port', { port })
  await waitFor('the answer to the port', () => answered.includes('port'))
  assert.equal((await new Agent(port).call('GET', '/status', { token: NEW_TOKEN })).status, 200)
  assert.deepEqual(answered, ['token', 'port'])
})

/** Holds the check of the folder until the test lets it go. */
function holdFolder(t: TestContext, folder: string): { asked: () => Promise<unknown>; letGo: () => void } {
  const { realpath } = fs
  const held = Promise.withResolvers<void>()
  let isAsked = false
  const mocked = t.mock.method(fs, 'realpath', async (path: string) => {
    if (path === folder) {
      isAsked = true
      await held.promise
    }
    return realpath(path)
  })
  syncBuiltinESMExports()
  onCleanup(t, () => {
    mocked.mock.restore()
    syncBuiltinESMExports()
  })
  return { asked: () => waitFor('the check of the folder', () => isAsked), letGo: held.resolve }
}

/** A folder that is accepted and in which nothing can be saved, so a capture tells whether it is in use. */
function unwritable(t: TestContext): string {
  const file = join(tempDir(t), 'file')
  writeFileSync(file, '')
  return join(file, 'folder')
}

const CAPTURE = { url: 'http://127.0.0.1/', format: 'png' }

test('of two folders the later one is in use and the reply to the first one says so', async (t) => {
  const { engine, agent } = await setup(t)
  await engine.ok({ type: 'settings.update', defaultProfile: await engine.create('work') })
  const [first, last] = [tempDir(t), unwritable(t)]
  const folder = holdFolder(t, first)
  const waiting = engine.ok({ type: 'settings.update', captureDir: first })
  await folder.asked()
  assert.deepEqual(await engine.ok({ type: 'settings.update', captureDir: last }), {})
  folder.letGo()
  const reply = await waiting
  // A folder that can be written gets as far as the fake browser, which has no tabs.
  await agent.fails(400, 'bad_request', 'POST', '/capture', { body: { ...CAPTURE, save: true } })
  assert.deepEqual(reply, { replaced: ['captureDir'] })
})

test('of two default profiles the later one is in use and the folder of the first command stays', async (t) => {
  const { engine, agent, driver } = await setup(t)
  const [first, last] = [await engine.create('work'), await engine.create('lab-a')]
  const captureDir = unwritable(t)
  const folder = holdFolder(t, captureDir)
  const waiting = engine.ok({ type: 'settings.update', captureDir, defaultProfile: first })
  await folder.asked()
  assert.deepEqual(await engine.ok({ type: 'settings.update', defaultProfile: last }), {})
  folder.letGo()
  const reply = await waiting
  await agent.fails(400, 'bad_request', 'POST', '/capture', { body: { ...CAPTURE, save: true } })
  assert.equal(driver.launches.length, 0)
  // The fake browser has no tabs, so this is as far as it gets.
  await agent.fails(502, 'browser_launch_failed', 'POST', '/capture', { body: CAPTURE })
  assert.equal(basename(driver.launches[0]?.userDataDir ?? ''), last)
  assert.deepEqual(reply, { replaced: ['defaultProfile'] })
})

test('of two tokens the later one is in use and the reply to the first one says so', async (t) => {
  const { engine, agent } = await setup(t)
  const [first, last] = ['a'.repeat(TOKEN.length), 'b'.repeat(TOKEN.length)]
  const captureDir = tempDir(t)
  const folder = holdFolder(t, captureDir)
  const waiting = engine.ok({ type: 'settings.update', captureDir, token: first })
  await folder.asked()
  assert.deepEqual(await engine.ok({ type: 'settings.update', token: last }), {})
  folder.letGo()
  const reply = await waiting
  assert.equal((await agent.call('GET', '/status', { token: last })).status, 200)
  await agent.fails(401, 'unauthorized', 'GET', '/status', { token: first })
  assert.deepEqual(reply, { replaced: ['token'] })
})

test('a later port that is refused does not replace the port of an earlier command', async (t) => {
  const { engine } = await setup(t)
  const { port: taken } = await holdPort(t)
  const [captureDir, port] = [tempDir(t), pickPort()]
  const folder = holdFolder(t, captureDir)
  const waiting = engine.ok({ type: 'settings.update', captureDir, port })
  await folder.asked()
  await engine.fails({ type: 'settings.update', port: taken }, 'port_in_use')
  folder.letGo()
  const reply = await waiting
  assert.deepEqual(engine.state.api, { listening: true, port, error: null })
  assert.equal(await answers(port), true)
  assert.deepEqual(reply, {})
})

test('a move that waits behind the one of a later command does nothing and its reply says so', async (t) => {
  const { engine } = await setup(t)
  const [first, last] = [pickPort(), pickPort()]
  const opening = Promise.withResolvers<void>()
  let isOpening = false
  const listen = Reflect.get(Server.prototype, 'listen') as (this: Server, ...args: unknown[]) => Server
  const mocked = t.mock.method(Server.prototype, 'listen', function (this: Server, ...args: unknown[]) {
    if ((args[0] as { port?: number } | undefined)?.port !== last) return listen.apply(this, args)
    isOpening = true
    void opening.promise.then(() => listen.apply(this, args))
    return this
  })
  onCleanup(t, () => mocked.mock.restore())
  // The engine waits for a move that is under way when it stops.
  onCleanup(t, opening.resolve)

  const captureDir = tempDir(t)
  const folder = holdFolder(t, captureDir)
  const waiting = engine.ok({ type: 'settings.update', captureDir, port: first })
  await folder.asked()
  const later = engine.ok({ type: 'settings.update', port: last })
  await waitFor('the opening of the later port', () => isOpening)
  folder.letGo()
  // The first command gets from its folder to its port.
  await sleep(50)
  opening.resolve()
  const replies = await Promise.all([waiting, later])
  assert.deepEqual(engine.state.api, { listening: true, port: last, error: null })
  assert.deepEqual([await answers(first), await answers(last)], [false, true])
  assert.deepEqual(replies, [{ replaced: ['port'] }, {}])
})

test('the reply to a command that no other one replaces names no field', async (t) => {
  const { engine } = await setup(t)
  const defaultProfile = await engine.create('work')
  const fields = { token: NEW_TOKEN, port: pickPort(), captureDir: tempDir(t), defaultProfile }
  assert.deepEqual(await engine.ok({ type: 'settings.update', ...fields }), {})
  // The same port again is no move, and no later command has replaced it.
  assert.deepEqual(await engine.ok({ type: 'settings.update', port: fields.port }), {})
})

for (const [method, body] of [['PATCH', { name: 'lab-a' }], ['DELETE', undefined]] as const) {
  test(`${method} allowed at the moment the port and then the token change changes nothing`, async (t) => {
    const { engine, agent } = await setup(t)
    const profileId = await engine.create('work')
    const calling = agent.fails(401, 'unauthorized', method, `/profiles/${profileId}`, { body })
    const { requestId } = await nextQuestion(engine)
    await Promise.all([
      engine.ok({ type: 'approval.resolve', requestId, allow: true }),
      engine.ok({ type: 'settings.update', port: pickPort() }),
      engine.ok({ type: 'settings.update', token: NEW_TOKEN }),
    ])
    await calling
    await sleep(20)
    assert.equal(engine.profile(profileId)?.name, 'work')
  })
}

test('a call that waits on a question gets its answer after a move that is refused', async (t) => {
  const { engine, agent } = await setup(t)
  const profileId = await engine.create('work')
  const calling = agent.call('PATCH', `/profiles/${profileId}`, { body: { name: 'lab-a' } })
  const { requestId } = await nextQuestion(engine)
  const { port } = await holdPort(t)
  await engine.fails({ type: 'settings.update', port }, 'port_in_use')
  await engine.ok({ type: 'approval.resolve', requestId, allow: true })
  assert.equal((await calling).status, 200)
})

test('a port that is taken at the start leaves the engine running and can be changed or tried again', async (t) => {
  const { other, port } = await holdPort(t)
  const { engine } = await setup(t, { port })
  const taken = { listening: false, port, error: 'port_in_use' }
  assert.deepEqual(engine.state.api, taken)
  await engine.create('work')
  const message = await engine.fails({ type: 'settings.update', port }, 'port_in_use')
  assert.equal(message, `Port ${port} is in use by another program. The API is closed.`)
  assert.deepEqual(engine.state.api, taken)

  const free = pickPort()
  await engine.ok({ type: 'settings.update', port: free })
  assert.deepEqual(engine.state.api, { listening: true, port: free, error: null })
  await engine.fails({ type: 'settings.update', port }, 'port_in_use')
  assert.deepEqual(engine.state.api, { listening: true, port: free, error: null })
  assert.equal((await new Agent(free).call('GET', '/status')).status, 200)
  await new Promise((resolve) => other.close(resolve))
  await engine.ok({ type: 'settings.update', port })
  assert.equal((await new Agent(port).call('GET', '/status')).status, 200)
})

test('a move that is refused while no port is open shows the port that was tried', async (t) => {
  const { engine } = await setup(t, { port: (await holdPort(t)).port })
  const { port } = await holdPort(t)
  await engine.fails({ type: 'settings.update', port }, 'port_in_use')
  assert.deepEqual(engine.state.api, { listening: false, port, error: 'port_in_use' })
})

test('moves to other ports run one after another and none runs after the stop', async (t) => {
  const { api } = await serve(t)
  const ports = [pickPort(), pickPort(), pickPort()] as const
  await Promise.all(ports.map((port) => api.listen(port)))
  assert.deepEqual(api.view, { listening: true, port: ports[2], error: null })
  assert.deepEqual([await answers(ports[0]), await answers(ports[1]), await answers(ports[2])], [false, false, true])

  // The engine stops while a move is under way.
  const late = pickPort()
  const moving = api.listen(late)
  await api.close()
  await moving
  assert.equal(api.view.listening, false)
  assert.equal(await answers(late), false)
  api.refuseAll(engineStops())
  await api.listen(late)
  assert.equal(api.view.listening, false)
  assert.equal(await answers(late), false)
})

test('the same port again is no move and closes no connection', async (t) => {
  const list = Promise.withResolvers<unknown[]>()
  let isRunning = false
  const { api, agent } = await serve(t, () => {
    isRunning = true
    return list.promise
  })
  const calling = agent.call('GET', '/profiles/p/tabs')
  await waitFor('the call', () => isRunning)
  await api.listen(agent.port)
  list.resolve([])
  const { status, headers } = await calling
  assert.deepEqual([status, headers.get('connection')], [200, 'keep-alive'])
})

test('bytes that are not HTTP do not get into a file that is being sent', async (t) => {
  const log = captureLog(t)
  const path = join(tempDir(t), 'capture')
  // More than the buffers of a connection hold.
  const content = Buffer.alloc(60_000_000, '0123456789')
  await writeFile(path, content)
  const { agent } = await serve(t, async () => ({ file: await open(path), format: 'png', size: content.length, truncated: false, savedAs: null }))
  const body = '{"format":"png"}'
  const socket = connect({ port: agent.port, host: '127.0.0.1' })
  socket.on('error', () => {})
  const closed = new Promise((resolve) => socket.once('close', resolve))
  const head = ['POST /v1/tabs/t/capture HTTP/1.1', `Host: 127.0.0.1:${agent.port}`, `Authorization: Bearer ${TOKEN}`, 'Content-Type: application/json', `Content-Length: ${body.length}`]
  socket.write([...head, '', body].join('\r\n'))
  // The start of the file is there and nobody reads on.
  await new Promise((resolve) => socket.once('readable', resolve))
  socket.write('this is not HTTP\r\n\r\n')
  await waitFor('the log', () => log().includes('not valid HTTP'))
  const chunks: Buffer[] = []
  socket.on('data', (chunk: Buffer) => chunks.push(chunk))
  await closed
  const all = Buffer.concat(chunks)
  const start = all.indexOf('\r\n\r\n') + 4
  assert.match(all.subarray(0, start).toString(), /^HTTP\/1\.1 200 /)
  const got = all.subarray(start)
  assert.ok(got.length > 0 && got.length < content.length, String(got.length))
  assert.ok(got.equals(content.subarray(0, got.length)), 'another text is in the file')
})

test('a call whose own body is not valid HTTP gets its answer', async (t) => {
  const log = captureLog(t)
  const { agent } = await serve(t)
  const socket = connect({ port: agent.port, host: '127.0.0.1' })
  socket.on('error', () => {})
  let answer = ''
  socket.setEncoding('utf8').on('data', (chunk: string) => (answer += chunk))
  const closed = new Promise((resolve) => socket.once('close', resolve))
  const head = ['POST /v1/profiles HTTP/1.1', `Host: 127.0.0.1:${agent.port}`, `Authorization: Bearer ${TOKEN}`, 'Content-Type: application/json', 'Transfer-Encoding: chunked']
  socket.write([...head, '', ''].join('\r\n'))
  // The call has passed the gate and waits for its body.
  await sleep(100)
  socket.write('no size\r\n')
  await closed
  assert.match(answer, /^HTTP\/1\.1 400 [^]*"bad_request"/)
  assert.ok(log().includes('not valid HTTP'))
})

test('bytes that are not HTTP on one connection do not end a call that waits on another', async (t) => {
  captureLog(t)
  const list = Promise.withResolvers<unknown[]>()
  let isRunning = false
  const { agent } = await serve(t, () => {
    isRunning = true
    return list.promise
  })
  let isAnswered = false
  const calling = agent.call('GET', '/profiles/p/tabs').finally(() => (isAnswered = true))
  await waitFor('the call', () => isRunning)
  assertError(await sendRaw(agent.port, 'this is not HTTP\r\n\r\n'), 400, 'bad_request')
  assert.equal(isAnswered, false)
  list.resolve([])
  const { status, body } = await calling
  assert.deepEqual([status, body], [200, { tabs: [] }])
})

test('a port that is taken gives the code of the system and leaves an open port as it was', async (t) => {
  captureLog(t)
  const { api } = await serve(t)
  const other = (await serve(t)).api
  const before = other.view
  assert.equal(await other.listen(api.view.port), 'EADDRINUSE')
  assert.equal(other.listenError, null)
  assert.deepEqual(other.view, before)
  assert.equal(before.listening, true)
})

test('the code of the system for a port that is taken is kept while no port is open', async (t) => {
  captureLog(t)
  const { port } = await holdPort(t)
  const api = new ApiServer({ host: { limits: DEFAULT_LIMITS } as ApiHost, token: () => TOKEN, port, limits: DEFAULT_LIMITS })
  onCleanup(t, () => api.close())
  assert.equal(await api.listen(port), 'EADDRINUSE')
  assert.equal(api.listenError, 'EADDRINUSE')
  assert.deepEqual(api.view, { listening: false, port, error: 'port_in_use' })
})

test('a default profile has to exist and a refused update changes nothing', async (t) => {
  const { engine, agent } = await setup(t)
  const update = { type: 'settings.update', token: NEW_TOKEN, defaultProfile: 'p_aaaaaaaaaaaa' } as const
  await engine.fails(update, 'bad_request')
  assert.equal((await agent.call('GET', '/status')).status, 200)
  await engine.ok({ type: 'settings.update', defaultProfile: await engine.create('work') })
  await engine.ok({ type: 'settings.update', defaultProfile: null })
})

for (const [work, fields] of [
  ['opens a port', () => ({ port: pickPort() })],
  ['checks a folder', (t: TestContext) => ({ captureDir: tempDir(t) })],
] as const) {
  test(`a default profile that is deleted while its command ${work} is not the default`, async (t) => {
    const { engine } = await setup(t)
    const defaultProfile = await engine.create('work')
    await Promise.all([
      engine.ok({ type: 'settings.update', ...fields(t), defaultProfile }),
      engine.ok({ type: 'profiles.delete', profileId: defaultProfile }),
    ])
    const agent = new Agent(engine.state.api.port)
    const { message } = await agent.fails(400, 'bad_request', 'POST', '/capture', { body: { url: 'http://127.0.0.1/', format: 'png' } })
    assert.match(message, /no default profile/)
  })
}

// Shutdown and log

test('stop ends open calls with an answer, takes no new ones and frees the port', async (t) => {
  const { engine, agent } = await setup(t)
  const profileId = await engine.create('work')
  const calling = agent.fails(503, 'shutting_down', 'DELETE', `/profiles/${profileId}`)
  const { requestId } = await nextQuestion(engine)
  // A client that never sends the rest of its request must not hold up the stop.
  const idle = connect({ port: agent.port, host: '127.0.0.1' })
  idle.on('error', () => {})
  idle.write('GET /v1/status HTTP/1.1\r\n')
  await sleep(20)
  const started = Date.now()
  assert.equal(await engine.engine.stop(), true)
  assert.ok(Date.now() - started < 2_000)
  await calling
  assert.deepEqual(closed(engine), [{ requestId, reason: 'shutdown' }])
  await assert.rejects(agent.call('GET', '/status'), { name: 'TypeError' })
  assert.equal((await new TestEngine(t, new FakeDriver(), tempDir(t), { port: agent.port }).start()).state.api.listening, true)
})

test('a call that arrives while the engine stops is refused', async (t) => {
  const { engine, agent } = await setup(t)
  const body = '{"name":"work"}'
  const socket = connect({ port: agent.port, host: '127.0.0.1' })
  let text = ''
  socket.setEncoding('utf8').on('data', (chunk: string) => (text += chunk))
  const request = rawRequest(
    'POST /v1/profiles HTTP/1.1',
    [`Host: 127.0.0.1:${agent.port}`, `Authorization: Bearer ${TOKEN}`, 'Content-Type: application/json', `Content-Length: ${body.length}`],
    body,
  )
  // A connection with half a request on it stays open for a moment.
  socket.write(request.slice(0, 40))
  await sleep(50)
  const stopping = engine.engine.stop()
  socket.write(request.slice(40))
  await new Promise((resolve) => socket.once('close', resolve))
  assert.match(text, /^HTTP\/1\.1 503 [^]*"shutting_down"/)
  assert.equal(await stopping, true)
  assert.deepEqual(engine.state.profiles, [])
})

test('a list of tabs gets its answer when the engine stops', async (t) => {
  let isRunning = false
  const { api, agent } = await serve(t, () => {
    isRunning = true
    return never()
  })
  const calling = agent.call('GET', '/profiles/p/tabs', { signal: AbortSignal.timeout(5_000) })
  await waitFor('the call', () => isRunning)
  api.refuseAll(engineStops())
  assert.equal((await calling).status, 503)
})

test('a caller without the token is not told that the engine stops', async (t) => {
  const { api, agent } = await serve(t)
  api.refuseAll(engineStops())
  await agent.fails(401, 'unauthorized', 'GET', '/status', { token: '' })
  await agent.fails(503, 'shutting_down', 'GET', '/status')
})

test('a refused body is not waited for once the engine stops', async (t) => {
  // A long wait for the body, so that a slow machine is not taken for one.
  const { api, agent } = await serve(t, undefined, { ...DEFAULT_LIMITS, refusedBodyMs: 30_000 })
  api.refuseAll(engineStops())
  const started = performance.now()
  // The rest of the body never comes.
  const head = `POST /v1/profiles HTTP/1.1\r\nHost: 127.0.0.1:${agent.port}\r\nContent-Type: application/json\r\nContent-Length: 5\r\n\r\n`
  assert.equal((await sendRaw(agent.port, `${head}{`)).status, 401)
  assert.ok(performance.now() - started < 10_000)
})

test('the log has method, route, status and time of a call and nothing it carried', async (t) => {
  const { engine, agent } = await setup(t)
  const id = await engine.create('secret-marker')
  const log = captureLog(t)
  await agent.tabs('secret-marker')
  await agent.fails(401, 'unauthorized', 'GET', '/status?token=secret-marker', { token: 'secret-marker'.repeat(3) })
  await agent.fails(404, 'not_found', 'POST', '/secret-marker', { body: { x: 'secret-marker' } })
  await agent.fails(400, 'bad_request', 'GET', '/%zz-secret-marker')
  await agent.fails(400, 'bad_request', 'POST', `/profiles/${id}/tabs`, { body: { url: 'file:///secret-marker' } })
  await agent.fails(502, 'browser_launch_failed', 'POST', `/profiles/${id}/tabs`, { body: { url: 'http://secret-marker/' } })
  await sendRaw(agent.port, 'secret-marker\r\n\r\n')
  await waitFor('the log', () => log().includes('not valid HTTP'))
  assert.ok(!log().includes('secret-marker'), log())
  assert.ok(!log().includes(TOKEN))
  const lines = log().split('\n').filter((line) => line.includes(' info api ')).map((line) => line.split(' ').slice(3))
  assert.deepEqual(lines.map((line) => line.slice(0, 3).join(' ')), [
    'method=GET route=/v1/profiles/:id/tabs status=200',
    'method=GET route=/v1/status status=401',
    'method=POST route=unknown status=404',
    'method=GET route=unknown status=400',
    'method=POST route=/v1/profiles/:id/tabs status=400',
    'method=POST route=/v1/profiles/:id/tabs status=502',
  ])
  for (const line of lines) assert.match(line.slice(3).join(' '), /^ms=\d+$/)
})
