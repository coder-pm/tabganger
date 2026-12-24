import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import type { AddressInfo } from 'node:net'
import { basename, join } from 'node:path'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import type { EngineConfig } from '../../src/engine.ts'
import type { ApprovalRequest, EngineMessage } from '../../src/protocol.ts'
import { Agent, rawRequest, sendRaw } from '../helpers/api.ts'
import { onCleanup, tempDir } from '../helpers/cleanup.ts'
import { TOKEN } from '../helpers/environment.ts'
import { FakeDriver } from '../helpers/fake-driver.ts'
import { TestEngine } from '../helpers/in-process.ts'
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

/** Everything the engine logs from here on. */
function captureLog(t: TestContext): () => string {
  let text = ''
  t.mock.method(process.stderr, 'write', (chunk: string) => {
    text += chunk
    return true
  })
  return () => text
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
  assert.deepEqual(Object.keys(profile).sort(), ['askBeforeSubmit', 'createdAt', 'id', 'name', 'status'])
  assert.deepEqual([profile.name, profile.askBeforeSubmit, profile.status], ['work', true, 'stopped'])
  assert.deepEqual((await agent.call('GET', '/profiles')).body, { profiles: [profile] })
  assert.deepEqual(engine.state.profiles, [{ ...profile, pid: null }])
  await agent.fails(400, 'name_invalid', 'POST', '/profiles', { body: { name: '' } })
  await agent.fails(409, 'name_taken', 'POST', '/profiles', { body: { name: 'WORK' } })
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

// Schemas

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
    ['POST', `/profiles/${id}/tabs`, { url, 'secret-marker': 1 }],
    ['POST', '/tabs/t_example/navigate', { url, wait: true }],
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
  const body = { url: 'http://127.0.0.1/', format: 'png', profile, save: true }
  for (const [captureDir, status, code] of [
    ['secret-marker', 400, 'bad_request'],
    [file, 500, 'internal'],
    [join(file, 'folder'), 500, 'internal'],
  ] as const) {
    await engine.ok({ type: 'settings.update', captureDir })
    const { message } = await agent.fails(status, code, 'POST', '/capture', { body })
    assert.ok(!message.includes('secret-marker'), message)
  }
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

test('a port that is taken leaves the engine running and can be changed or tried again', async (t) => {
  const other = createServer()
  await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve))
  onCleanup(t, () => void other.close())
  const { port } = other.address() as AddressInfo
  const { engine } = await setup(t, { port })
  const taken = { listening: false, port, error: 'port_in_use' }
  assert.deepEqual(engine.state.api, taken)
  await engine.create('work')
  await engine.ok({ type: 'settings.update', port })
  assert.deepEqual(engine.state.api, taken)

  const free = pickPort()
  await engine.ok({ type: 'settings.update', port: free })
  assert.deepEqual(engine.state.api, { listening: true, port: free, error: null })
  await engine.ok({ type: 'settings.update', port })
  assert.deepEqual(engine.state.api, taken)
  await assert.rejects(new Agent(free).call('GET', '/status'), { name: 'TypeError' })
  await new Promise((resolve) => other.close(resolve))
  await engine.ok({ type: 'settings.update', port })
  assert.equal((await new Agent(port).call('GET', '/status')).status, 200)
})

test('a default profile has to exist and a refused update changes nothing', async (t) => {
  const { engine, agent } = await setup(t)
  const update = { type: 'settings.update', token: NEW_TOKEN, defaultProfile: 'p_aaaaaaaaaaaa' } as const
  await engine.fails(update, 'bad_request')
  assert.equal((await agent.call('GET', '/status')).status, 200)
  await engine.ok({ type: 'settings.update', defaultProfile: await engine.create('work') })
  await engine.ok({ type: 'settings.update', defaultProfile: null })
})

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
