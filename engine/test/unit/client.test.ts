import assert from 'node:assert/strict'
import dns from 'node:dns'
import { symlinkSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, RequestListener } from 'node:http'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createServer as createTcpServer, Socket } from 'node:net'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { defaultDataDir, tokenFileIn } from '../../src/client/defaults.ts'
import type { Answer, Call } from '../../src/client/http.ts'
import { call } from '../../src/client/http.ts'
import type { Connection } from '../../src/client/settings.ts'
import { findEngine, readText, SettingsError } from '../../src/client/settings.ts'
import { onCleanup, tempDir } from '../helpers/cleanup.ts'
import { TOKEN } from '../helpers/environment.ts'
import { waitFor } from '../helpers/wait.ts'

const STATUS: Call = { method: 'GET', path: '/v1/status' }

function connection(port: number, host = '127.0.0.1'): Connection {
  return { address: { host, port, source: 'default' }, token: { value: TOKEN, source: 'TABGANGER_TOKEN', file: null } }
}

/** A web server on a free port. Returns the port and every request it got. */
async function serve(t: TestContext, answer: RequestListener): Promise<{ port: number; requests: IncomingMessage[] }> {
  const requests: IncomingMessage[] = []
  const server = createServer((request, response) => {
    requests.push(request)
    answer(request, response)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  onCleanup(t, () => {
    server.closeAllConnections()
    server.close()
  })
  return { port: (server.address() as AddressInfo).port, requests }
}

/** Connections to this port fail with the error. Without one they never come to an end, as behind a firewall that drops everything. */
function blockPort(t: TestContext, port: number, error?: Error): void {
  const connect = Reflect.get(Socket.prototype, 'connect') as (...args: unknown[]) => Socket
  t.mock.method(Socket.prototype, 'connect', function (this: Socket & { connecting: boolean }, ...args: unknown[]) {
    const [options] = args.flat() as Array<{ port?: number }>
    if (options?.port !== port) return connect.apply(this, args)
    this.connecting = true
    return error ? this.destroy(error) : this
  } as never)
}

test('a call sends the token, the host that the gate wants and no origin', async (t) => {
  const { port, requests } = await serve(t, (_request, response) => response.end('{"a":"ä"}'))
  assert.deepEqual(await call(connection(port, 'localhost'), STATUS), { isConnected: true, status: 200, body: { a: 'ä' } })
  const [request] = requests
  assert.deepEqual([request?.method, request?.url], ['GET', '/v1/status'])
  assert.deepEqual(request?.headersDistinct.host, [`127.0.0.1:${port}`])
  assert.deepEqual(request?.headersDistinct.authorization, [`Bearer ${TOKEN}`])
  assert.equal(request?.headers.origin, undefined)
  assert.equal(request?.headers['content-type'], undefined)

  await call({ ...connection(port), token: null }, STATUS)
  assert.equal(requests[1]?.headers.authorization, undefined)
})

test('a call sends its body as JSON', async (t) => {
  const { port, requests } = await serve(t, (request, response) => request.pipe(response.writeHead(201)))
  const body = { text: 'ä€😀' }
  assert.deepEqual(await call(connection(port), { method: 'POST', path: '/v1/x', body }), { isConnected: true, status: 201, body })
  assert.equal(requests[0]?.headers['content-type'], 'application/json')
})

test('a call for a file gets its bytes with 200 and JSON with an error', async (t) => {
  const bytes = Buffer.from([0x89, 0x50, 0x00, 0xff])
  const { port } = await serve(t, ({ url }, response) => {
    if (url === '/error') response.writeHead(409).end('{"a":1}')
    else response.writeHead(200, { 'content-type': 'image/png', ...(url === '/long' ? { 'x-tabganger-truncated': 'true' } : {}) }).end(bytes)
  })
  const ask = (path: string): Promise<Answer> => call(connection(port), { method: 'POST', path, isFile: true })
  const answer = { isConnected: true, status: 200, body: undefined }
  assert.deepEqual(await ask('/'), { ...answer, file: { bytes, type: 'image/png', isTruncated: false } })
  assert.deepEqual(await ask('/long'), { ...answer, file: { bytes, type: 'image/png', isTruncated: true } })
  assert.deepEqual(await ask('/error'), { isConnected: true, status: 409, body: { a: 1 } })
})

test('a long answer arrives whole and one that is not JSON has no body', async (t) => {
  const long = JSON.stringify('x'.repeat(5_000_000))
  const { port } = await serve(t, ({ url }, response) => response.end(url === '/long' ? long : '<html>'))
  const answer = await call(connection(port), { method: 'GET', path: '/long' })
  assert.equal(answer.status === 200 && (answer.body as string).length, 5_000_000)
  assert.deepEqual(await call(connection(port), STATUS), { isConnected: true, status: 200, body: undefined })
})

test('a redirect is not followed', async (t) => {
  const other = await serve(t, (_request, response) => response.end('{}'))
  const { port } = await serve(t, (_request, response) => response.writeHead(307, { location: `http://127.0.0.1:${other.port}/` }).end())
  assert.equal((await call(connection(port), STATUS)).status, 307)
  assert.equal(other.requests.length, 0)
})

test('a call knows whether the connection was made', async (t) => {
  const closed = createTcpServer()
  await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve))
  const { port: free } = closed.address() as AddressInfo
  await new Promise((resolve) => closed.close(resolve))
  assert.deepEqual(await call(connection(free), STATUS), { isConnected: false, status: null, code: 'ECONNREFUSED' })

  const { port } = await serve(t, ({ url, socket }, response) => {
    if (url === '/half') response.writeHead(200, { 'content-length': 100 }).write('{"a":')
    setTimeout(() => socket.destroy(), 20)
  })
  for (const [path, code] of [['/none', 'ECONNRESET'], ['/half', 'ANSWER_CUT']] as const) {
    assert.deepEqual(await call(connection(port), { method: 'POST', path }), { isConnected: true, status: null, code }, path)
  }
})

test('a refusal by one of several addresses counts more than the other errors', async (t) => {
  const errors = ['ENETUNREACH', 'ECONNREFUSED'].map((code) => Object.assign(new Error(), { code }))
  blockPort(t, 9, Object.assign(new AggregateError(errors), { code: 'ENETUNREACH' }))
  assert.deepEqual(await call(connection(9), STATUS), { isConnected: false, status: null, code: 'ECONNREFUSED' })
})

test('an abort hangs up, before and after the start of the answer', async (t) => {
  let hangUps = 0
  const { port, requests } = await serve(t, ({ url }, response) => {
    response.once('close', () => hangUps++)
    if (url === '/half') response.writeHead(200).write('{')
  })
  for (const [n, path] of ['/none', '/half'].entries()) {
    const abort = new AbortController()
    const answer = call(connection(port), { method: 'GET', path, signal: abort.signal })
    await waitFor('the request', () => requests.length === n + 1)
    await sleep(50)
    abort.abort()
    assert.deepEqual(await answer, { isConnected: true, status: null, code: 'ABORT_ERR' })
    await waitFor('the hang-up', () => hangUps === n + 1)
  }
  const early = await call(connection(port), { ...STATUS, signal: AbortSignal.abort() })
  assert.deepEqual(early, { isConnected: false, status: null, code: 'ABORT_ERR' })
  assert.equal(requests.length, 2)
})

test('the time for the connect ends with the connection', async (t) => {
  const { port } = await serve(t, (_request, response) => void setTimeout(() => response.end('{}'), 400))
  assert.equal((await call(connection(port), STATUS, 150)).status, 200)
  blockPort(t, 9)
  assert.deepEqual(await call(connection(9), STATUS, 50), { isConnected: false, status: null, code: 'CONNECT_TIMEOUT' })
})

test('a connect has 5 seconds and an answer may take longer', async (t) => {
  const { port } = await serve(t, (_request, response) => void setTimeout(() => response.end('{}'), 5_600))
  blockPort(t, 9)
  const started = performance.now()
  const blocked = call(connection(9), STATUS).then((answer): [Answer, number] => [answer, performance.now() - started])
  assert.equal((await call(connection(port), STATUS)).status, 200)
  const [answer, ms] = await blocked
  assert.deepEqual(answer, { isConnected: false, status: null, code: 'CONNECT_TIMEOUT' })
  assert.ok(ms > 4_900 && ms < 5_600, String(ms))
})

test('an answer has the time of its call, also when it has begun', async (t) => {
  let hangUps = 0
  const { port } = await serve(t, ({ url }, response) => {
    response.once('close', () => hangUps++)
    if (url === '/slow') response.writeHead(200).write('{')
  })
  for (const [n, path] of ['/none', '/slow'].entries()) {
    assert.deepEqual(await call(connection(port), { method: 'GET', path, answerMs: 200 }), { isConnected: true, status: null, code: 'ANSWER_TIMEOUT' })
    await waitFor('the hang-up', () => hangUps === n + 1)
  }
  const quick = await serve(t, (_request, response) => response.end('{}'))
  assert.equal((await call(connection(quick.port), { ...STATUS, answerMs: 5_000 })).status, 200)
})

test('an answer that is too large ends the call', async (t) => {
  let hangUps = 0
  const { port } = await serve(t, ({ url }, response) => {
    response.once('close', () => hangUps++)
    if (url === '/fits') return void response.end(JSON.stringify('x'.repeat(998)))
    const timer = setInterval(() => response.write('x'.repeat(400)), 5)
    response.once('close', () => clearInterval(timer))
  })
  assert.equal((await call(connection(port), { method: 'GET', path: '/fits' }, 5_000, 1_000)).status, 200)
  assert.deepEqual(await call(connection(port), STATUS, 5_000, 1_000), { isConnected: true, status: null, code: 'ANSWER_TOO_LARGE' })
  await waitFor('the hang-up', () => hangUps === 2)
})

test('localhost is 127.0.0.1 whatever the name leads to', async (t) => {
  const { port, requests } = await serve(t, (_request, response) => response.end('{}'))
  const lookup = t.mock.method(dns, 'lookup', (_host: string, _options: unknown, done: (error: null, addresses: object[]) => void) => done(null, [{ address: '::1', family: 6 }]))
  const env = { XDG_DATA_HOME: '/data', TABGANGER_URL: `http://localhost:${port}` }
  const engine = findEngine(env, files({ [tokenFileIn(defaultDataDir(process.platform, env))]: TOKEN }))
  assert.deepEqual([engine.address.host, engine.token.source], ['localhost', 'default'])
  assert.equal((await call(engine, STATUS)).status, 200)
  assert.deepEqual([requests.length, lookup.mock.callCount()], [1, 0])
})

test('each call has a connection of its own that is kept alive', async (t) => {
  const keepAlive = t.mock.method(Socket.prototype, 'setKeepAlive')
  const ports = new Set<number | undefined>()
  const { port } = await serve(t, ({ socket }, response) => {
    ports.add(socket.remotePort)
    response.end('{}')
  })
  await call(connection(port), STATUS)
  await call(connection(port), STATUS)
  assert.equal(ports.size, 2)
  assert.deepEqual(keepAlive.mock.calls.map((one) => one.arguments), [[true, 30_000], [true, 30_000]])
})

/** Files by their path. Every other one is missing. */
function files(all: Record<string, string> = {}) {
  return (path: string): string => {
    const text = all[path]
    if (text === undefined) throw Object.assign(new Error('missing'), { code: 'ENOENT' })
    return text
  }
}

const problem = (env: NodeJS.ProcessEnv, readFile = files()): string => {
  try {
    findEngine(env, readFile)
  } catch (error) {
    assert.ok(error instanceof SettingsError, String(error))
    assert.doesNotMatch(error.message, /[\u2014;!]|, and/, 'the writing rules')
    return error.message
  }
  return 'no problem'
}

test('the address comes from TABGANGER_URL or is the default', () => {
  const address = (url?: string) => findEngine({ TABGANGER_TOKEN: TOKEN, ...(url === undefined ? {} : { TABGANGER_URL: url }) }).address
  assert.deepEqual(address(), { host: '127.0.0.1', port: 7717, source: 'default' })
  for (const [url, host, port] of [
    ['http://host.docker.internal:7718', 'host.docker.internal', 7718],
    ['http://localhost:7717/', 'localhost', 7717],
    ['http://a.example', 'a.example', 80],
    ['http://[::1]:7717', '::1', 7717],
  ] as const) {
    assert.deepEqual(address(url), { host, port, source: 'TABGANGER_URL' })
  }
})

test('an address that can not be used is an error that does not repeat it', () => {
  for (const [url, what] of [
    ['http://${HOST}:7717', /^TABGANGER_URL still holds \$\{\. .* was not set where the agent started\.$/],
    ['', /^TABGANGER_URL is set but empty\./],
    ['secret', /^TABGANGER_URL is not an address\./],
    ['https://secret:7717', /does not begin with http:/],
    ['secret:7717', /does not begin with http:/],
    ['http://a:secret@localhost:7717', /holds a user name or a password/],
    ['http://localhost:7717/secret', /holds more than a host and a port/],
    ['http://localhost:7717?secret', /holds more than a host and a port/],
    ['http://localhost:7717/#secret', /holds more than a host and a port/],
    ['http://127.0.0.1:0', /^TABGANGER_URL has the port 0\./],
  ] as const) {
    const message = problem({ TABGANGER_URL: url, TABGANGER_TOKEN: TOKEN })
    assert.match(message, what)
    assert.doesNotMatch(message, /secret|HOST/)
  }
})

test('the token comes from the named file, then from the variable, then from the file of this computer', () => {
  const env = { TABGANGER_TOKEN_FILE: '/run/token', TABGANGER_TOKEN: 'b'.repeat(32), XDG_DATA_HOME: '/data' }
  const own = tokenFileIn(defaultDataDir(process.platform, env))
  const readFile = files({ '/run/token': `${'a'.repeat(32)}\n`, [own]: 'c'.repeat(32) })
  const token = (left: NodeJS.ProcessEnv) => findEngine({ XDG_DATA_HOME: '/data', ...left }, readFile).token
  assert.deepEqual(token(env), { value: 'a'.repeat(32), source: 'TABGANGER_TOKEN_FILE', file: '/run/token' })
  assert.deepEqual(token({ TABGANGER_TOKEN: env.TABGANGER_TOKEN }), { value: 'b'.repeat(32), source: 'TABGANGER_TOKEN', file: null })
  for (const url of [undefined, 'http://127.0.0.1:1', 'http://localhost:1']) {
    assert.deepEqual(token(url === undefined ? {} : { TABGANGER_URL: url }), { value: 'c'.repeat(32), source: 'default', file: own })
  }
})

test('the token of this computer does not go to another one', () => {
  const env = { XDG_DATA_HOME: '/data' }
  const readFile = files({ [tokenFileIn(defaultDataDir(process.platform, env))]: TOKEN })
  for (const host of ['host.docker.internal', '192.168.1.2', 'localhost.example', '[::1]']) {
    assert.match(problem({ ...env, TABGANGER_URL: `http://${host}:7717` }, readFile), /^TABGANGER_TOKEN_FILE and TABGANGER_TOKEN are not set\./)
  }
})

test('a source of the token that can not be used is an error and no other one is tried', () => {
  const env = { TABGANGER_TOKEN: TOKEN, XDG_DATA_HOME: '/data' }
  const own = tokenFileIn(defaultDataDir(process.platform, env))
  const good = { [own]: TOKEN }
  const named = /^The token file \/run\/token, named in TABGANGER_TOKEN_FILE, /
  const locked = (): string => {
    throw Object.assign(new Error(), { code: 'EACCES' })
  }
  for (const [readFile, what] of [
    [files(good), /is missing\./],
    [locked, /can't be read \(EACCES\)\./],
    [files({ ...good, '/run/token': ' \n' }), /is empty\./],
    [files({ ...good, '/run/token': 'secret'.repeat(5) }), /holds fewer than 32 characters\./],
    [files({ ...good, '/run/token': `${TOKEN}\n${TOKEN}` }), /holds a line break/],
  ] as const) {
    const message = problem({ ...env, TABGANGER_TOKEN_FILE: '/run/token' }, readFile)
    assert.match(message, named)
    assert.match(message, what)
    assert.doesNotMatch(message, /secret|test-token/)
  }
  for (const [token, what] of [
    ['', /^TABGANGER_TOKEN is set but empty\./],
    ['${SECRET}', /^TABGANGER_TOKEN still holds \$\{\./],
    ['secret', /^TABGANGER_TOKEN holds fewer than 32 characters\./],
  ] as const) {
    const message = problem({ ...env, TABGANGER_TOKEN: token }, files(good))
    assert.match(message, what)
    assert.doesNotMatch(message, /secret/i)
  }
  assert.match(problem({ ...env, TABGANGER_TOKEN_FILE: '${FILE}' }), /^TABGANGER_TOKEN_FILE still holds \$\{\./)
  assert.match(problem({ ...env, TABGANGER_TOKEN_FILE: '' }), /^TABGANGER_TOKEN_FILE is set but empty\./)
  assert.match(problem({ XDG_DATA_HOME: '/data' }), /, the default on this computer, is missing\. Start Tabganger on this computer/)
})

test('a token in the place of its file is not repeated', () => {
  for (const value of [TOKEN, `SECRET/${TOKEN}`, './token', '~/token']) {
    const message = problem({ TABGANGER_TOKEN_FILE: value }, files({ [value]: TOKEN }))
    assert.equal(
      message,
      'TABGANGER_TOKEN_FILE must hold the full path of the token file. Its value is not a full path. It is not shown here, because it may be the token itself. The token itself goes into TABGANGER_TOKEN.',
    )
  }
})

test('only a small file is read as the token file, also through a link', (t) => {
  const folder = tempDir(t)
  const [file, link, large] = ['file', 'link', 'large'].map((name) => join(folder, name)) as [string, string, string]
  writeFileSync(file, TOKEN.padEnd(4_096, '\n'))
  symlinkSync(file, link)
  writeFileSync(large, TOKEN.padEnd(4_097, '\n'))
  assert.equal(findEngine({ TABGANGER_TOKEN_FILE: link }).token.value, TOKEN)
  for (const path of [folder, '/dev/null']) {
    assert.equal(
      problem({ TABGANGER_TOKEN_FILE: path }, readText),
      `The token file ${path}, named in TABGANGER_TOKEN_FILE, can't be read (not a file). Check that it is a file and that you may read it.`,
    )
  }
  assert.equal(
    problem({ TABGANGER_TOKEN_FILE: large }, readText),
    `The token file ${large}, named in TABGANGER_TOKEN_FILE, is larger than 4,096 bytes. It must hold nothing but the token of Tabganger.`,
  )
})

test('the token file is read each time', (t) => {
  const file = join(tempDir(t), 'token')
  for (const token of ['a'.repeat(32), 'b'.repeat(32)]) {
    writeFileSync(file, `${token}\n`)
    assert.equal(findEngine({ TABGANGER_TOKEN_FILE: file }).token.value, token)
  }
})
