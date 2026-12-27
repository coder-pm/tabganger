import assert from 'node:assert/strict'
import { subscribe, unsubscribe } from 'node:diagnostics_channel'
import { once } from 'node:events'
import { connect } from 'node:net'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { checkRequest } from '../../src/api/gate.ts'
import type { Limits } from '../../src/limits.ts'
import type { Answer } from '../helpers/api.ts'
import { Agent, assertError, rawRequest, sendRaw } from '../helpers/api.ts'
import { tempDir } from '../helpers/cleanup.ts'
import { TOKEN } from '../helpers/environment.ts'
import { FakeDriver, fakePage } from '../helpers/fake-driver.ts'
import { TestEngine } from '../helpers/in-process.ts'
import { pickPort } from '../helpers/ports.ts'
import { waitFor } from '../helpers/wait.ts'

const AUTHORIZATION = `Authorization: Bearer ${TOKEN}`

async function start(t: TestContext, limits: Partial<Limits> = {}): Promise<{ engine: TestEngine; agent: Agent; host: string }> {
  const engine = await new TestEngine(t, new FakeDriver(), tempDir(t), { limits }).start()
  const { port } = engine.state.api
  return { engine, agent: new Agent(port), host: `Host: 127.0.0.1:${port}` }
}

function assertSafe({ headers }: Answer, what: string): void {
  assert.equal(headers.get('cache-control'), 'no-store', what)
  assert.equal(headers.get('x-content-type-options'), 'nosniff', what)
  assert.deepEqual([...headers.keys()].filter((name) => name.startsWith('access-control-')), [], what)
}

test('only the right token in the header passes', async (t) => {
  const { agent } = await start(t)
  assert.equal((await agent.call('GET', '/status')).status, 200)
  await agent.fails(401, 'unauthorized', 'GET', '/status', { token: '' })
  for (const authorization of [
    'Bearer',
    'Bearer ',
    `Bearer ${TOKEN}x`,
    `Bearer ${TOKEN.slice(0, -1)}`,
    `Bearer ${TOKEN.toUpperCase()}`,
    `Basic ${TOKEN}`,
    `Basic Bearer ${TOKEN}`,
    TOKEN,
  ]) {
    await agent.fails(401, 'unauthorized', 'GET', '/status', { token: '', headers: { authorization } })
  }
  // The word in front of the token can have any case.
  for (const word of ['bearer', 'BEARER']) {
    assert.equal((await agent.call('GET', '/status', { token: '', headers: { authorization: `${word} ${TOKEN}` } })).status, 200)
  }
  for (const query of [`?token=${TOKEN}`, `?access_token=${TOKEN}`, `?authorization=Bearer%20${TOKEN}`]) {
    await agent.fails(401, 'unauthorized', 'GET', `/status${query}`, { token: '' })
  }
})

test('a short token never matches, not even itself', () => {
  const short = 'x'.repeat(31)
  const head = (token: string) => ({
    target: '/v1/status',
    headers: { host: ['127.0.0.1:7717'], authorization: [`Bearer ${token}`] },
  })
  assert.equal(checkRequest(head(short), 7717, short)?.code, 'unauthorized')
  assert.equal(checkRequest(head(''), 7717, '')?.code, 'unauthorized')
  assert.equal(checkRequest(head(`${short}x`), 7717, `${short}x`), null)
})

test('a request for another host is refused, also with the token', async (t) => {
  const { agent, host } = await start(t)
  const { port } = agent
  const status = async (line: string, headers: string[]): Promise<Answer> =>
    sendRaw(port, rawRequest(line, [...headers, AUTHORIZATION]))
  assert.equal((await status('GET /v1/status HTTP/1.1', [host])).status, 200)
  for (const headers of [
    [`Host: localhost:${port}`],
    [`Host: LOCALHOST:${port}`],
    [`Host: 127.0.0.1.:${port}`],
    [`Host: 127.0.0.1:${port}.`],
    [`Host: 127.0.0.1:${port - 1}`],
    [`Host: 127.1:${port}`],
    [`Host: [::1]:${port}`],
    [`Host: example.com:${port}`],
    [`Host: EXAMPLE.com:${port}`],
    ['Host: 127.0.0.1'],
    ['Host:'],
    [],
    [host, `Host: example.com:${port}`],
  ]) {
    assertError(await status('GET /v1/status HTTP/1.1', headers), 403, 'forbidden')
  }
  assertError(await status('GET /v1/status HTTP/1.0', []), 403, 'forbidden')
})

test('a full address as the target counts as the host', async (t) => {
  const { agent, host } = await start(t)
  for (const target of [
    `http://example.com:${agent.port}/v1/status`,
    `http://localhost:${agent.port}/v1/status`,
    // Only the start is the address of the API.
    `http://127.0.0.1:${agent.port}.example.com/v1/status`,
    `http://127.0.0.1:${agent.port}@example.com/v1/status`,
  ]) {
    const answer = await sendRaw(agent.port, rawRequest(`GET ${target} HTTP/1.1`, [host, AUTHORIZATION]))
    assertError(answer, 403, 'forbidden')
  }
  const own = `http://127.0.0.1:${agent.port}/v1/status`
  assertError(await sendRaw(agent.port, rawRequest(`GET ${own} HTTP/1.1`, [host])), 401, 'unauthorized')
  assert.equal((await sendRaw(agent.port, rawRequest(`GET ${own} HTTP/1.1`, [host, AUTHORIZATION]))).status, 200)
})

test('any Origin is refused, also with the token', async (t) => {
  const { agent, host } = await start(t)
  for (const origin of ['https://example.com', 'null', `http://127.0.0.1:${agent.port}`, '']) {
    const request = rawRequest('GET /v1/status HTTP/1.1', [host, AUTHORIZATION, `Origin: ${origin}`])
    assertError(await sendRaw(agent.port, request), 403, 'forbidden')
  }
})

test('an Origin behind 1,000 other headers is seen', async (t) => {
  const { agent, host } = await start(t)
  const filler = Array<string>(1_000).fill('a: b')
  const call = (...headers: string[]) =>
    sendRaw(agent.port, rawRequest('GET /v1/status HTTP/1.1', [host, AUTHORIZATION, ...filler, ...headers]))
  assertError(await call('Origin: https://example.com'), 403, 'forbidden')
  assertError(await call(`Host: example.com:${agent.port}`), 403, 'forbidden')
  assert.equal((await call()).status, 200)
})

test('a client that waits before it sends its body is told to go on only after the gate', async (t) => {
  const { agent, host, engine } = await start(t)
  const body = '{"name":"work"}'
  const send = async (...headers: string[]): Promise<string> => {
    const socket = connect({ port: agent.port, host: '127.0.0.1' })
    let text = ''
    socket.setEncoding('utf8').on('data', (chunk: string) => {
      text += chunk
      if (text === 'HTTP/1.1 100 Continue\r\n\r\n') socket.write(body)
    })
    const lines = [host, 'Expect: 100-continue', 'Content-Type: application/json', `Content-Length: ${body.length}`]
    socket.write(rawRequest('POST /v1/profiles HTTP/1.1', [...lines, ...headers]))
    await new Promise((resolve) => socket.once('close', resolve))
    return text
  }
  assert.match(await send(), /^HTTP\/1\.1 401 /)
  assert.match(await send(AUTHORIZATION, 'Origin: https://example.com'), /^HTTP\/1\.1 403 /)
  assert.equal(engine.state.profiles.length, 0)
  assert.match(await send(AUTHORIZATION), /^HTTP\/1\.1 100 Continue\r\n\r\nHTTP\/1\.1 201 /)
  assert.equal(engine.state.profiles[0]?.name, 'work')
})

test('a request that a page made is refused by its Sec-Fetch-Site', async (t) => {
  const { agent, host } = await start(t)
  const call = (...sites: string[]) =>
    sendRaw(
      agent.port,
      rawRequest('GET /v1/status HTTP/1.1', [host, AUTHORIZATION, ...sites.map((site) => `Sec-Fetch-Site: ${site}`)]),
    )
  for (const sites of [['cross-site'], ['same-site'], ['same-origin'], [''], ['none', 'cross-site']]) {
    assertError(await call(...sites), 403, 'forbidden')
  }
  assert.equal((await call('none')).status, 200)
})

test('the checks run in their order: host, origin, fetch site, token', () => {
  const headers: Record<string, string[]> = {
    host: ['example.com'],
    origin: ['https://example.com'],
    'sec-fetch-site': ['cross-site'],
  }
  const messages: string[] = []
  for (const name of ['host', 'origin', 'sec-fetch-site', 'authorization']) {
    const refusal = checkRequest({ target: '/', headers }, 7717, TOKEN)
    messages.push(`${refusal?.code} ${refusal?.message}`)
    if (name === 'host') headers.host = ['127.0.0.1:7717']
    else delete headers[name]
  }
  assert.equal(new Set(messages).size, 4)
  assert.deepEqual(messages.map((message) => message.split(' ')[0]), ['forbidden', 'forbidden', 'forbidden', 'unauthorized'])
  assert.match(messages[1] ?? '', /Origin/)
  assert.match(messages[2] ?? '', /Sec-Fetch-Site/)
})

test('a preflight is refused', async (t) => {
  const { agent, host } = await start(t)
  const request = rawRequest('OPTIONS /v1/profiles HTTP/1.1', [
    host,
    'Origin: https://example.com',
    'Access-Control-Request-Method: POST',
    'Access-Control-Request-Headers: authorization',
  ])
  const answer = await sendRaw(agent.port, request)
  assertError(answer, 403, 'forbidden')
  assertSafe(answer, 'preflight')
})

test('the gate stands before every path, method and body', async (t) => {
  const { agent, host, engine } = await start(t)
  const { port } = agent
  const long = 'x'.repeat(2 * 1024 * 1024)
  const lines = [
    'GET /v1/status',
    'GET /',
    'GET /nothing',
    'HEAD /v1/status',
    'OPTIONS /v1/status',
    'TRACE /v1/status',
    'PUT /v1/profiles',
    'PROPFIND /v1/profiles',
    'POST /v1/profiles',
    'DELETE /v1/tabs/t_example',
    // Not a valid path. No hook of the framework sees these two.
    'GET /v1/%zz',
    'GET /v1/profiles/%E0%A4%A/tabs',
    `GET /v1/profiles/${'x'.repeat(2_000)}/tabs`,
  ]
  for (const line of lines) {
    const what = line.slice(0, 40)
    const answer = await sendRaw(port, rawRequest(`${line} HTTP/1.1`, [host]))
    if (line.startsWith('HEAD')) assert.deepEqual([answer.status, answer.body], [401, null])
    else assertError(answer, 401, 'unauthorized')
    assertSafe(answer, what)
    const foreign = await sendRaw(port, rawRequest(`${line} HTTP/1.1`, [`Host: example.com:${port}`, AUTHORIZATION]))
    assert.equal(foreign.status, 403, what)
  }
  const upload = [host, 'Content-Type: application/json', `Content-Length: ${long.length}`]
  assertError(await sendRaw(port, rawRequest('POST /v1/profiles HTTP/1.1', upload, long)), 401, 'unauthorized')
  assert.deepEqual(engine.state.profiles, [])
})

test('every kind of answer has the safe headers and no CORS header', async (t) => {
  const { agent, host, engine } = await start(t)
  const { port } = agent
  const own = [host, AUTHORIZATION]
  const json = 'Content-Type: application/json'
  const post = (path: string, headers: string[], body: string): string =>
    rawRequest(`POST ${path} HTTP/1.1`, [...own, ...headers, `Content-Length: ${Buffer.byteLength(body)}`], body)
  const id = await engine.create('work')
  const large = 'x'.repeat(2 * 1024 * 1024)
  const cases: Array<[string, number, string | null, string]> = [
    ['status', 200, null, rawRequest('GET /v1/status HTTP/1.1', own)],
    ['created', 201, null, post('/v1/profiles', [json], '{"name":"lab-a"}')],
    ['unknown path', 404, 'not_found', rawRequest('GET /v1/nothing HTTP/1.1', own)],
    ['no version', 404, 'not_found', rawRequest('GET /status HTTP/1.1', own)],
    ['wrong method', 404, 'not_found', rawRequest('PUT /v1/status HTTP/1.1', own)],
    ['HEAD', 404, null, rawRequest('HEAD /v1/status HTTP/1.1', own)],
    ['OPTIONS', 404, 'not_found', rawRequest('OPTIONS /v1/status HTTP/1.1', own)],
    ['TRACE', 404, 'not_found', rawRequest('TRACE /v1/status HTTP/1.1', own)],
    ['WebSocket', 200, null, rawRequest('GET /v1/status HTTP/1.1', [...own, 'Upgrade: websocket'])],
    ['no such tab', 404, 'tab_not_found', rawRequest('DELETE /v1/tabs/t_example HTTP/1.1', own)],
    ['no such profile', 404, 'profile_not_found', rawRequest('GET /v1/profiles/nobody/tabs HTTP/1.1', own)],
    ['name taken', 409, 'name_taken', post('/v1/profiles', [json], '{"name":"work"}')],
    ['form body', 415, 'unsupported_media_type', post('/v1/profiles', ['Content-Type: application/x-www-form-urlencoded'], 'name=x')],
    ['text body', 415, 'unsupported_media_type', post('/v1/profiles', ['Content-Type: text/plain'], '{"name":"x"}')],
    ['no content type', 415, 'unsupported_media_type', post('/v1/profiles', [], '{"name":"x"}')],
    ['broken content type', 415, 'unsupported_media_type', post('/v1/profiles', ['Content-Type: x'], '{"name":"x"}')],
    ['too large', 413, 'too_large', post('/v1/profiles', [json], large)],
    ['too large in pieces', 413, 'too_large', rawRequest('POST /v1/profiles HTTP/1.1', [...own, json, 'Transfer-Encoding: chunked'], `${large.length.toString(16)}\r\n${large}\r\n0\r\n\r\n`)],
    ['not JSON', 400, 'bad_request', post('/v1/profiles', [json], '{"name":')],
    ['empty JSON', 400, 'bad_request', post('/v1/profiles', [json], '')],
    ['prototype', 400, 'bad_request', post('/v1/profiles', [json], '{"name":"x","__proto__":{}}')],
    ['bad path', 400, 'bad_request', rawRequest('GET /v1/%zz HTTP/1.1', own)],
    ['long parameter', 400, 'bad_request', rawRequest(`GET /v1/profiles/${'x'.repeat(2_000)}/tabs HTTP/1.1`, own)],
    ['broken request line', 400, 'bad_request', 'this is not HTTP\r\n\r\n'],
    ['broken header', 400, 'bad_request', rawRequest('GET /v1/status HTTP/1.1', [...own, 'no colon'])],
    ['large headers', 413, 'too_large', rawRequest('GET /v1/status HTTP/1.1', [...own, `X-Large: ${'x'.repeat(20_000)}`])],
    ['unknown Expect', 200, null, rawRequest('GET /v1/status HTTP/1.1', [...own, 'Expect: something'])],
    ['browser fails', 502, 'browser_launch_failed', post(`/v1/profiles/${id}/tabs`, [json], '{"url":"http://127.0.0.1/"}')],
  ]
  for (const [what, status, code, request] of cases) {
    const answer = await sendRaw(port, request)
    assertSafe(answer, what)
    if (code === null) assert.equal(answer.status, status, what)
    else assertError(answer, status, code)
  }
  assert.deepEqual(engine.state.profiles.map(({ name }) => name), ['work', 'lab-a'])
})

/** Sends the first part of a request, looks after 300 ms whether an answer has come, and sends the rest. */
async function inTwoParts(port: number, first: string, rest: string): Promise<{ early: string; answer: string }> {
  const socket = connect({ port, host: '127.0.0.1' })
  let answer = ''
  socket.setEncoding('utf8').on('data', (chunk: string) => (answer += chunk))
  socket.on('error', () => {})
  const closed = new Promise((resolve) => socket.once('close', resolve))
  socket.write(first)
  await sleep(300)
  const early = answer
  socket.write(rest)
  await closed
  return { early, answer }
}

test('a refused request gets its answer when its body has been sent', async (t) => {
  const { agent, host, engine } = await start(t)
  const half = 'x'.repeat(1024 * 1024)
  const json = 'Content-Type: application/json'
  const whole = rawRequest('POST /v1/profiles HTTP/1.1', [host, json, `Content-Length: ${2 * half.length}`], half)
  const chunk = `${half.length.toString(16)}\r\n${half}\r\n`
  const inPieces = rawRequest('POST /v1/profiles HTTP/1.1', [host, AUTHORIZATION, json, 'Transfer-Encoding: chunked'], chunk + chunk)
  const badPath = rawRequest('POST /v1/%zz HTTP/1.1', [host, json, `Content-Length: ${2 * half.length}`], half)
  for (const [what, status, first, rest] of [
    ['no token', 401, whole, half],
    ['too large', 413, whole.replace(host, `${host}\r\n${AUTHORIZATION}`), half],
    ['too large in pieces', 413, inPieces, `${chunk}0\r\n\r\n`],
    ['bad path', 401, badPath, half],
  ] as const) {
    const { early, answer } = await inTwoParts(agent.port, first, rest)
    assert.equal(early, '', what)
    assert.match(answer, new RegExp(`^HTTP/1\\.1 ${status} `), what)
  }
  assert.deepEqual(engine.state.profiles, [])
})

test('a refused request whose body never ends or is very large gets its answer all the same', async (t) => {
  const { agent, host } = await start(t, { refusedBodyMs: 1_000, refusedBodyBytes: 100_000 })
  // The connection would stay open, but what comes next on it is not a request.
  const head = `POST /v1/profiles HTTP/1.1\r\n${host}\r\nContent-Type: application/json\r\nContent-Length: 1000000\r\n\r\n`
  const ask = async (body: string, start = head): Promise<{ answer: string; ms: number }> => {
    const started = performance.now()
    const { status } = await sendRaw(agent.port, start + body)
    return { answer: String(status), ms: performance.now() - started }
  }
  const slow = await ask('x'.repeat(10))
  assert.equal(slow.answer, '401')
  assert.ok(slow.ms >= 900 && slow.ms < 4_000, `${slow.ms} ms`)
  const large = await ask('x'.repeat(200_000))
  assert.equal(large.answer, '401')
  assert.ok(large.ms < 900, `${large.ms} ms`)
  // Nothing comes from these two, so nothing is waited for.
  for (const start of [rawRequest('POST /v1/profiles HTTP/1.1', [host]), rawRequest('POST /v1/profiles HTTP/1.1', [host, 'Expect: 100-continue', 'Content-Length: 1000000'])]) {
    const fast = await ask('', start)
    assert.equal(fast.answer, '401')
    assert.ok(fast.ms < 900, `${fast.ms} ms`)
  }
})

test('a request behind one that closes the connection is not carried out', async (t) => {
  const { agent, host, engine } = await start(t)
  const post = (body: string): string =>
    `POST /v1/profiles HTTP/1.1\r\n${host}\r\n${AUTHORIZATION}\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`
  const socket = connect({ port: agent.port, host: '127.0.0.1' })
  let text = ''
  socket.setEncoding('utf8').on('data', (chunk: string) => (text += chunk))
  socket.on('error', () => {})
  const closed = new Promise((resolve) => socket.once('close', resolve))
  socket.write(post('x'.repeat(2 * 1024 * 1024)) + post('{"name":"made"}'))
  await closed
  assert.deepEqual(text.match(/HTTP\/1\.1 \d+/g), ['HTTP/1.1 413'])
  await sleep(100)
  assert.deepEqual(engine.state.profiles, [])
})

test('a request that comes while the last answer of an old port goes out is not carried out', async (t) => {
  const { promise: loaded, resolve: load } = Promise.withResolvers<null>()
  const driver = new FakeDriver()
  // The title makes an answer that does not fit into the buffers of the connection.
  const page = fakePage({ goto: () => loaded, evaluate: () => Promise.resolve({ title: 'x'.repeat(20_000_000), status: 200 }) as never })
  driver.onLaunch = (session) => (session.newTab = () => Promise.resolve(page))
  const engine = await new TestEngine(t, driver, tempDir(t)).start()
  const { port } = engine.state.api
  const post = (path: string, body: string): string =>
    `POST ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n${AUTHORIZATION}\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`
  const arrived: string[] = []
  const note = (message: unknown): void => void arrived.push((message as { request: { url: string } }).request.url)
  subscribe('http.server.request.start', note)
  t.after(() => unsubscribe('http.server.request.start', note))
  const { profile } = (await new Agent(port).call('POST', '/profiles', { body: { name: 'work' } })).body as { profile: { id: string } }

  const socket = connect({ port, host: '127.0.0.1' })
  socket.on('error', () => {})
  const closed = new Promise((resolve) => socket.once('close', resolve))
  socket.write(post(`/v1/profiles/${profile.id}/tabs`, '{"url":"http://127.0.0.1/"}'))
  await waitFor('the tab', () => driver.sessions[0]?.opened)
  await engine.ok({ type: 'settings.update', port: pickPort() })
  load(null)
  // The rest of the answer waits in the engine until the client reads on.
  const [start] = (await once(socket, 'data')) as [Buffer]
  socket.pause()
  assert.match(start.toString(), /^HTTP\/1\.1 201 [^]*connection: close/i)
  socket.write(post('/v1/profiles', '{"name":"behind"}'))
  await waitFor('the second request', () => arrived.length === 3)
  socket.resume()
  await closed
  assert.deepEqual(engine.state.profiles.map(({ name }) => name), ['work'])
})

test('a refused request whose body is on its way gets its answer when the engine stops', async (t) => {
  const { agent, host, engine } = await start(t)
  const head = `POST /v1/profiles HTTP/1.1\r\n${host}\r\nContent-Type: application/json\r\nContent-Length: 5\r\n\r\n`
  const answer = sendRaw(agent.port, `${head}{"`)
  await sleep(100)
  const started = performance.now()
  assert.equal(await engine.engine.stop(), true)
  assert.ok(performance.now() - started < 1_000, 'the stop waits for no body')
  assertError(await answer, 401, 'unauthorized')
})
