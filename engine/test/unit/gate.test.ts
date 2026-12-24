import assert from 'node:assert/strict'
import { connect } from 'node:net'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import { checkRequest } from '../../src/api/gate.ts'
import type { Answer } from '../helpers/api.ts'
import { Agent, assertError, rawRequest, sendRaw } from '../helpers/api.ts'
import { tempDir } from '../helpers/cleanup.ts'
import { TOKEN } from '../helpers/environment.ts'
import { FakeDriver } from '../helpers/fake-driver.ts'
import { TestEngine } from '../helpers/in-process.ts'

const AUTHORIZATION = `Authorization: Bearer ${TOKEN}`

async function start(t: TestContext): Promise<{ engine: TestEngine; agent: Agent; host: string }> {
  const engine = await new TestEngine(t, new FakeDriver(), tempDir(t)).start()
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
    TOKEN,
  ]) {
    await agent.fails(401, 'unauthorized', 'GET', '/status', { token: '', headers: { authorization } })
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
  for (const target of [`http://example.com:${agent.port}/v1/status`, `http://localhost:${agent.port}/v1/status`]) {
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
