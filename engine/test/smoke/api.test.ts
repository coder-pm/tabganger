import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { connect } from 'node:net'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import type { ApprovalRequest } from '../../src/protocol.ts'
import type { RunOverrides } from '../../src/run.ts'
import { startSite } from '../site/server.ts'
import { Agent, rawRequest, sendRaw } from '../helpers/api.ts'
import { onCleanup, tempDir } from '../helpers/cleanup.ts'
import { configureMessage, EngineProcess } from '../helpers/engine-process.ts'
import { BROWSERS_DIR, SANDBOX, TOKEN } from '../helpers/environment.ts'
import { pickPort } from '../helpers/ports.ts'
import { waitFor } from '../helpers/wait.ts'

/** An engine as the app starts it, and an agent that has its token. */
async function start(t: TestContext, overrides?: RunOverrides): Promise<{ engine: EngineProcess; agent: Agent; dataDir: string }> {
  const dataDir = tempDir(t)
  const engine = new EngineProcess(t, overrides ? { overrides } : {})
  await engine.configure(dataDir)
  const { api } = await engine.state()
  assert.deepEqual(api, { listening: true, port: api.port, error: null })
  return { engine, dataDir, agent: new Agent(api.port) }
}

/** The error code of a connection attempt, or null when it worked. */
function tryConnect(host: string, port: number): Promise<string | null> {
  return new Promise((resolve) => {
    const socket = connect({ host, port })
    socket.once('connect', () => {
      socket.destroy()
      resolve(null)
    })
    socket.once('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? 'unknown'))
  })
}

test('only 127.0.0.1 reaches the API', async (t) => {
  const { agent } = await start(t)
  assert.equal(await tryConnect('127.0.0.1', agent.port), null)
  const others = Object.values(networkInterfaces())
    .flatMap((addresses) => addresses ?? [])
    // A link-local IPv6 address needs the name of its network card.
    .filter(({ address, scopeid }) => address !== '127.0.0.1' && !scopeid)
    .map(({ address }) => address)
  if (others.length === 0) return t.skip('this computer has no other address')
  for (const address of others) assert.equal(await tryConnect(address, agent.port), 'ECONNREFUSED', address)
})

test('a taken port leaves a managed engine running', async (t) => {
  const { agent } = await start(t)
  const engine = new EngineProcess(t)
  await engine.configure(tempDir(t), { port: agent.port })
  assert.deepEqual((await engine.state()).api, { listening: false, port: agent.port, error: 'port_in_use' })
  await engine.create('work')
  const port = pickPort()
  assert.ok((await engine.command({ type: 'settings.update', id: 'move', port })).ok)
  await engine.state((state) => state.api.listening && state.api.port === port)
  assert.equal((await new Agent(port).call('GET', '/status')).status, 200)
})

test('configure with a default profile that does not exist is refused and can be sent again', async (t) => {
  const dataDir = tempDir(t)
  const engine = new EngineProcess(t, { overrides: { lockWaitMs: 1_000 } })
  const wrong = configureMessage(dataDir, { id: 'wrong', defaultProfile: 'p_aaaaaaaaaaaa' })
  engine.send(wrong)
  engine.send({ type: 'profiles.list', id: 'early' })
  const reply = await engine.reply('wrong')
  assert.ok(!reply.ok && reply.error.code === 'bad_request')
  const early = await engine.reply('early')
  assert.ok(!early.ok && early.error.code === 'not_configured')
  await engine.configure(dataDir)
  await engine.create('work')
})

for (const mode of ['ask', 'allow', 'deny']) {
  test(`a standalone engine with --approve=${mode}`, async (t) => {
    const dataDir = tempDir(t)
    const engine = new EngineProcess(t, { args: ['--standalone', '--data-dir', dataDir, `--approve=${mode}`] })
    const { api } = await engine.state()
    const agent = new Agent(api.port)
    const token = readFileSync(join(dataDir, 'api-token'), 'utf8').trim()
    const profileId = await engine.create('work')
    const rename = (name: string) => agent.call('PATCH', '/profiles/work', { token, body: { name } })
    const questions = (): ApprovalRequest[] => engine.messages.filter((message) => message.type === 'approval.request')
    if (mode === 'deny') {
      assert.equal((await rename('lab-a')).status, 403)
    } else if (mode === 'allow') {
      assert.equal((await rename('lab-a')).status, 200)
    } else {
      for (const [n, allow] of [false, true].entries()) {
        const calling = rename('lab-a')
        const { requestId } = await waitFor('the question', () => questions()[n])
        await engine.state((state) => state.approvals[0]?.requestId === requestId)
        assert.ok((await engine.command({ type: 'approval.resolve', id: `answer ${n}`, requestId, allow })).ok)
        assert.equal((await calling).status, allow ? 200 : 403)
        const again = await engine.command({ type: 'approval.resolve', id: `again ${n}`, requestId, allow: true })
        assert.ok(!again.ok && again.error.code === 'approval_not_found')
      }
    }
    assert.equal(questions().length, mode === 'ask' ? 2 : 0)
    const list = await engine.command({ type: 'profiles.list', id: 'list' })
    assert.ok(list.ok)
    const [profile] = list.result.profiles as Array<{ id: string; name: string }>
    assert.deepEqual([profile?.id, profile?.name], [profileId, mode === 'deny' ? 'work' : 'lab-a'])
  })
}

test('a client that disconnects and a user who is late, in the real process', async (t) => {
  const { engine, agent } = await start(t, { limits: { approvalMs: 300 } })
  await engine.create('work')
  const client = new AbortController()
  const calling = agent.call('DELETE', '/profiles/work', { signal: client.signal })
  await engine.state((state) => state.approvals.length === 1)
  client.abort()
  await assert.rejects(calling)
  const reasons = (): string[] => engine.messages.filter((message) => message.type === 'approval.closed').map(({ reason }) => reason)
  await waitFor('the end of the question', () => reasons().length === 1)
  await agent.fails(408, 'approval_timeout', 'DELETE', '/profiles/work')
  assert.deepEqual(reasons(), ['client_gone', 'timeout'])
  await waitFor('the log', () => engine.stderr.includes('status=499'))
})

test('bytes that are not HTTP behind an open call end the connection without an answer', async (t) => {
  const { engine, agent } = await start(t)
  await engine.create('work')
  const socket = connect({ port: agent.port, host: '127.0.0.1' })
  socket.on('error', () => {})
  let answer = ''
  socket.setEncoding('utf8').on('data', (chunk: string) => (answer += chunk))
  const closed = new Promise((resolve) => socket.once('close', resolve))
  socket.write(`DELETE /v1/profiles/work HTTP/1.1\r\nHost: 127.0.0.1:${agent.port}\r\nAuthorization: Bearer ${TOKEN}\r\n\r\n`)
  await waitFor('the question', () => engine.messages.find((message) => message.type === 'approval.request'))
  socket.write('this is not HTTP\r\n\r\n')
  await closed
  assert.equal(answer, '')
  await waitFor('the end of the question', () => engine.messages.find((message) => message.type === 'approval.closed' && message.reason === 'client_gone'))
  await waitFor('the log', () => engine.stderr.includes('not valid HTTP'))
  const { status, body } = await agent.call('GET', '/status')
  assert.deepEqual([status, (body as { profiles: number }).profiles], [200, 1])
})

test('an Allow after the computer has slept past the end of the question does nothing, in the real process', async (t) => {
  const engine = new EngineProcess(t, { script: join(import.meta.dirname, '../helpers/sleeping-engine.ts') })
  await engine.configure(tempDir(t))
  const agent = new Agent((await engine.state()).api.port)
  await engine.create('work')
  const failure = agent.fails(408, 'approval_timeout', 'DELETE', '/profiles/work')
  const { requestId } = await waitFor('the question', () => engine.messages.find((message) => message.type === 'approval.request'))
  engine.child.kill('SIGUSR2')
  await waitFor('the sleep', () => engine.stderr.includes('slept\n'))
  const reply = await engine.command({ type: 'approval.resolve', id: 'late', requestId, allow: true })
  assert.ok(!reply.ok && reply.error.code === 'approval_not_found')
  await failure
  assert.deepEqual(engine.messages.filter((message) => message.type === 'approval.closed'), [{ type: 'approval.closed', requestId, reason: 'timeout' }])
  assert.equal(((await agent.call('GET', '/status')).body as { profiles: number }).profiles, 1)
})

test('a capture puts no URL, title, path or token into the log', async (t) => {
  const site = await startSite()
  onCleanup(t, () => site.close())
  const captureDir = join(tempDir(t), 'secret-marker')
  const { engine, agent } = await start(t, { sandbox: SANDBOX, browsersDir: BROWSERS_DIR })
  assert.ok((await engine.command({ type: 'settings.update', id: 'folder', captureDir })).ok)
  await engine.create('work')
  const marked = { profile: 'work', url: `${site.url}/long?n=2&title=secret-marker` }
  await agent.capture('/capture', { ...marked, format: 'png' })
  const { headers } = await agent.capture('/capture', { ...marked, format: 'pdf', save: true })
  assert.match(headers.get('x-tabganger-file') ?? '', /secret-marker/)
  const { id } = await agent.openTab('work', marked.url)
  await agent.capture(`/tabs/${id}/capture`, { format: 'png', fullPage: false })
  // The folder turns into something that can't be written, then the page hangs.
  assert.ok((await engine.command({ type: 'settings.update', id: 'file', captureDir: '/dev/null/secret-marker' })).ok)
  const failures = [
    await agent.fails(400, 'bad_request', 'POST', '/capture', { body: { ...marked, format: 'png', save: true } }),
    await agent.fails(504, 'timeout', 'POST', '/capture', {
      body: { profile: 'work', url: `${site.url}/loop?ms=0&secret-marker`, format: 'png', timeoutMs: 1_000 },
    }),
  ]
  engine.send({ type: 'shutdown', id: 'end' })
  assert.deepEqual(await engine.exited, { code: 0, signal: null })
  assert.match(engine.stderr, /status=504/)
  assert.match(engine.stderr, /info api method=POST route=\/v1\/capture status=200 ms=\d+/)
  for (const output of [engine.stdout, engine.stderr, JSON.stringify(failures)]) {
    for (const secret of [TOKEN, 'secret-marker', site.url]) assert.ok(!output.includes(secret), output)
  }
})

test('the token and the URLs of a call are in no output and in no answer', async (t) => {
  const site = await startSite()
  onCleanup(t, () => site.close())
  const { engine, agent } = await start(t, { sandbox: SANDBOX, browsersDir: BROWSERS_DIR })
  const wrong = 'wrong-token-secret-marker-0123456789-0123456789'
  const answers: unknown[] = []
  const call = async (...[method, path, options]: Parameters<Agent['call']>): Promise<number> => {
    const { status, body } = await agent.call(method, path, options)
    if (status >= 400) answers.push(body)
    return status
  }
  await engine.create('work')
  assert.equal(await call('GET', '/status', { token: wrong }), 401)
  assert.equal(await call('GET', `/status?token=${TOKEN}`, { token: '' }), 401)
  assert.equal(await call('GET', `/${TOKEN}`), 404)
  assert.equal(await call('GET', `/%zz${TOKEN}`), 400)
  assert.equal(await call('POST', '/profiles', { text: `{"name":"${TOKEN}` }), 400)
  assert.equal(await call('POST', '/profiles', { body: { [TOKEN]: 1 } }), 400)
  const host = `Host: 127.0.0.1:${agent.port}`
  answers.push((await sendRaw(agent.port, `${TOKEN}\r\n\r\n`)).body)
  answers.push((await sendRaw(agent.port, rawRequest('GET /v1/status HTTP/1.1', [host, `Authorization: Bearer ${TOKEN}`, 'broken']))).body)

  const marked = (origin: string): { body: { url: string } } => ({ body: { url: `${origin}/account?key=secret-marker` } })
  const nobody = marked(`http://127.0.0.1:${pickPort()}`)
  assert.equal(await call('POST', '/profiles/work/tabs', nobody), 502)
  assert.equal(await call('POST', '/profiles/work/tabs', marked(site.url)), 409)
  const tab = await agent.openTab('work', `${site.url}/?key=secret-marker`)
  assert.equal(await call('POST', `/tabs/${tab.id}/navigate`, nobody), 502)
  assert.equal(await call('POST', `/tabs/${tab.id}/navigate`, { body: { url: 'file:///secret-marker' } }), 400)
  engine.send({ type: 'shutdown', id: 'end' })
  assert.deepEqual(await engine.exited, { code: 0, signal: null })

  assert.equal(answers.length, 12)
  assert.match(engine.stderr, /info api method=POST route=\/v1\/tabs\/:id\/navigate status=502 ms=\d+/)
  for (const output of [engine.stdout, engine.stderr, JSON.stringify(answers)]) {
    for (const secret of [TOKEN, wrong, 'secret-marker']) assert.ok(!output.includes(secret), output)
  }
})

test('a shutdown while a tab is being opened ends the engine cleanly and fast', async (t) => {
  const site = await startSite()
  onCleanup(t, () => site.close())
  for (let n = 0; n < 10; n++) {
    const { engine, agent } = await start(t, { sandbox: SANDBOX, browsersDir: BROWSERS_DIR })
    const profileId = await engine.create('work')
    assert.ok((await engine.command({ type: 'profile.open', id: 'open', profileId })).ok)
    const body = { url: `${site.url}/` }
    // The engine may be gone before it has answered.
    const calling = agent.call('POST', '/profiles/work/tabs', { body }).catch(() => null)
    await sleep(30)
    const started = Date.now()
    engine.send({ type: 'shutdown', id: 'end' })
    assert.deepEqual(await engine.exited, { code: 0, signal: null }, `round ${n}`)
    assert.ok(Date.now() - started < 3_000, `round ${n}: ${Date.now() - started} ms`)
    await calling
  }
})
