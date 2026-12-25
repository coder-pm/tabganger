import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import { createServer } from 'node:net'
import { test } from 'node:test'
import type { Place } from '../../src/client/doctor.ts'
import { doctor, isContainer } from '../../src/client/doctor.ts'
import type { Answer } from '../../src/client/http.ts'
import { call } from '../../src/client/http.ts'
import { onCleanup } from '../helpers/cleanup.ts'
import { TOKEN } from '../helpers/environment.ts'

const UNAUTHORIZED: Answer = { isConnected: true, status: 401, body: { error: { code: 'unauthorized', message: 'No.' } } }
const RUNNING = { state: 'running', version: '0.1.0', browser: { status: 'ready', progress: null }, profiles: 2, tabs: 0, attention: [] }
const REPLACE = 'To replace the token, stop Tabganger, delete its token file, start it again and give the new token to the agent.'
const DOCKER = 'http://host.docker.internal:7717'

const json = (status: number, body: unknown = {}): Answer => ({ isConnected: true, status, body })
const failed = (code: string, isConnected = false): Answer => ({ isConnected, status: null, code })

interface Setup extends Partial<Omit<Place, 'call'>> {
  /** The answers to the call without the token, to the one with it and to the list of profiles. */
  answers?: Answer[]
  /** The files and folders that are there. */
  there?: string[]
}

/** Runs the checks with an engine that is fine, except for what the test changes. */
async function run({ answers = [], there = [], ...rest }: Setup = {}): Promise<{ isReached: boolean; lines: string[]; last: string; sent: string[] }> {
  const all = [UNAUTHORIZED, json(200, RUNNING), json(200, { profiles: [{ name: 'work' }, { name: 'lab a' }] })]
  for (const [n, answer] of answers.entries()) all[n] = answer
  const lines: string[] = []
  const sent: string[] = []
  const isReached = await doctor(
    {
      env: { TABGANGER_TOKEN: TOKEN },
      readFile: (path) => {
        if (path === '/run/token') return TOKEN
        throw Object.assign(new Error(), { code: 'ENOENT' })
      },
      exists: (path) => there.includes(path),
      lookup: () => Promise.resolve('192.168.65.254'),
      version: '0.1.0',
      call: ({ token }, { method, path }) => {
        sent.push(`${method} ${path} ${token === null ? 'without' : 'with'}`)
        return Promise.resolve(all[sent.length - 1] ?? failed('no answer left'))
      },
      ...rest,
    },
    { line: (text) => lines.push(text), quote: (text) => lines.push(`| ${text}`) },
  )
  assert.ok(!lines.join('\n').includes(TOKEN), 'the token is not printed')
  for (const line of lines) assert.doesNotMatch(line, /[\u2014;!]|, and/, 'the writing rules')
  return { isReached, lines, last: lines.at(-1) ?? '', sent }
}

test('doctor prints each check and what the engine says about itself', async () => {
  const { isReached, lines, sent } = await run()
  assert.equal(isReached, true)
  assert.deepEqual(lines, [
    'Address: ok. http://127.0.0.1:7717, the default because TABGANGER_URL is not set.',
    'Token: ok. It comes from TABGANGER_TOKEN.',
    'Name: ok. 127.0.0.1 is an IP address.',
    'Port: ok. Something listens on 7717.',
    'Tabganger: ok. It answers on this port.',
    'Access: ok. Tabganger accepts the token.',
    'Engine: version 0.1.0',
    'This command: version 0.1.0',
    'Browser: ready',
    'Profiles:',
    '| work',
    '| lab a',
  ])
  assert.deepEqual(sent, ['GET /v1/status without', 'GET /v1/status with', 'GET /v1/profiles with'])
})

test('doctor names the sources of the address and the token', async () => {
  const { lines } = await run({ env: { TABGANGER_URL: DOCKER, TABGANGER_TOKEN_FILE: '/run/token' } })
  assert.deepEqual(lines.slice(0, 3), [
    `Address: ok. ${DOCKER}, from TABGANGER_URL.`,
    'Token: ok. It comes from the file /run/token, named in TABGANGER_TOKEN_FILE.',
    'Name: ok. host.docker.internal is 192.168.65.254.',
  ])
})

test('doctor stops at an address or a token that can not be used', async () => {
  const address = await run({ env: { TABGANGER_URL: 'http://localhost/v1', TABGANGER_TOKEN: TOKEN } })
  assert.deepEqual([address.isReached, address.lines.length, address.sent], [false, 1, []])
  assert.match(address.last, /^Address: failed\. TABGANGER_URL holds more than a host and a port\./)
  const token = await run({ env: { TABGANGER_TOKEN_FILE: '/gone' } })
  assert.deepEqual([token.isReached, token.lines.length, token.sent], [false, 2, []])
  assert.match(token.last, /^Token: failed\. The token file \/gone, named in TABGANGER_TOKEN_FILE, is missing\./)
})

test('doctor says what to do about a name that does not resolve', async () => {
  const lookup = (): Promise<string> => Promise.reject(new Error('ENOTFOUND'))
  const docker = await run({ env: { TABGANGER_URL: DOCKER, TABGANGER_TOKEN: TOKEN }, lookup })
  assert.deepEqual([docker.isReached, docker.sent], [false, []])
  assert.equal(
    docker.last,
    'Name: failed. The name host.docker.internal does not resolve here. With Docker on Linux without Docker Desktop, start the container with `--network host` and use `http://127.0.0.1:7717`. The container then shares the network of the host and can reach every local service there.',
  )
  const other = await run({ env: { TABGANGER_URL: 'http://a.example:7717', TABGANGER_TOKEN: TOKEN }, lookup })
  assert.equal(other.last, 'Name: failed. The name a.example does not resolve here. Check TABGANGER_URL.')
})

test('doctor tells why the port does not answer', async () => {
  const refused = [failed('ECONNREFUSED')]
  const what = 'Port: failed. Nothing listens there, or a firewall of this place refuses the address.'
  const start = `${what} Start Tabganger on the host with \`tabganger start --foreground\`.`
  const inside = `${what} If this container has its own network, set \`TABGANGER_URL\` to \`http://host.docker.internal:7717\`. If it uses the network of the host, start Tabganger on the host.`
  const there = ['/.dockerenv']
  const env = { TABGANGER_URL: DOCKER, TABGANGER_TOKEN: TOKEN }
  assert.equal((await run({ answers: refused })).last, start)
  assert.equal((await run({ answers: refused, there })).last, inside)
  assert.equal((await run({ answers: refused, there, env })).last, start)
  for (const ip of ['127.0.1.1', '::1']) assert.equal((await run({ answers: refused, there, env, lookup: () => Promise.resolve(ip) })).last, inside)

  const silent = await run({ answers: [failed('CONNECT_TIMEOUT')] })
  assert.equal(silent.last, 'Port: failed. No answer. A firewall of this place may block the address.')
  assert.deepEqual([silent.isReached, silent.sent.length], [false, 1])
  assert.equal((await run({ answers: [failed('EHOSTUNREACH')] })).last, 'Port: failed. The connection failed with the error EHOSTUNREACH.')
})

test('doctor does not send the token to another program', async () => {
  const text = `Tabganger: failed. Another program answers on this port, not Tabganger. If a tool call went there, that program has seen the token. ${REPLACE}`
  for (const answer of [json(200, RUNNING), json(401), json(401, { error: 'unauthorized' }), json(404, UNAUTHORIZED), failed('HPE_INVALID_CONSTANT', true)]) {
    const { isReached, last, sent } = await run({ answers: [answer] })
    assert.deepEqual([isReached, last, sent], [false, text, ['GET /v1/status without']])
  }
})

test('doctor does not wait for a program that takes the connection and says nothing', async (t) => {
  const server = createServer(() => {})
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  onCleanup(t, () => void server.close())
  const lines: string[] = []
  const place: Place = {
    env: { TABGANGER_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, TABGANGER_TOKEN: TOKEN },
    readFile: () => '',
    exists: () => false,
    lookup: (host) => Promise.resolve(host),
    call,
    version: '0.1.0',
    answerMs: 200,
  }
  assert.equal(await doctor(place, { line: (text) => lines.push(text), quote: () => {} }), false)
  // The limit of the test is shorter than a second.
  assert.equal(
    lines.at(-1),
    'Tabganger: failed. Something took the connection and gave no answer in 0 seconds. If Tabganger runs in a terminal window, its output may be held. Press Ctrl+Q in that window. If it does not, another program listens on this port.',
  )
})

test('doctor names a port that is passed on to another one', async () => {
  const refused: Answer = json(403, { error: { code: 'forbidden', message: 'The host of the request is not the API. Use 127.0.0.1 and the port of the API.' } })
  const { isReached, last, sent } = await run({ answers: [refused], env: { TABGANGER_URL: 'http://127.0.0.1:9000', TABGANGER_TOKEN: TOKEN } })
  const text = 'Tabganger: failed. Tabganger answers but takes no request for the port 9000. It listens on another port and something passes this one on to it. Use the same port on both sides.'
  assert.deepEqual([isReached, last, sent], [false, text, ['GET /v1/status without']])
  // Another program with a 403 of its own is still another program.
  assert.match((await run({ answers: [json(403)] })).last, /^Tabganger: failed\. Another program answers/)
})

test('doctor tells why the engine does not take the token', async () => {
  for (const [answer, text] of [
    [UNAUTHORIZED, 'This is not the token of that engine. If you replaced the token, restart the container.'],
    [json(403), 'The engine did not accept the request. Check the port.'],
    [json(503), 'Tabganger is stopping. Try again when it runs.'],
    [json(500), 'The engine gave an answer that this command does not know, with the status 500. Its log may say more.'],
    [json(200, 'hello'), 'The engine gave an answer that this command does not know, with the status 200. Its log may say more.'],
    [failed('ECONNRESET', true), 'The engine did not answer the call with the token (ECONNRESET). Try again.'],
  ] as const) {
    const { isReached, last } = await run({ answers: [UNAUTHORIZED, answer] })
    assert.deepEqual([isReached, last], [false, `Access: failed. ${text}`])
  }
})

test('doctor warns about another version, a Docker socket and the folder of the token', async () => {
  const old = await run({ version: '0.0.9' })
  assert.ok(old.lines.includes('Warning: the two versions differ. Use the same one on both sides.'))

  const socket = await run({ there: ['/.dockerenv', '/var/run/docker.sock'] })
  assert.match(socket.last, /^Warning: this place has a Docker socket.* A program here can start containers on the host and so reach everything Tabganger keeps\.$/)
  const folder = await run({ env: { TABGANGER_TOKEN_FILE: '/run/token' }, there: ['/.dockerenv', '/run/profiles'] })
  assert.match(folder.last, /Mount only the token file, read-only\. Never mount its folder\.$/)
  assert.deepEqual([old.isReached, socket.isReached, folder.isReached], [true, true, true])
})

test('doctor gives no warning about a container on the host itself', async () => {
  // There the token file always lies beside the profiles and a Docker socket is common.
  const { isReached, lines } = await run({ env: { TABGANGER_TOKEN_FILE: '/run/token' }, there: ['/var/run/docker.sock', '/run/profiles'] })
  assert.equal(isReached, true)
  assert.deepEqual(lines.filter((line) => line.startsWith('Warning')), [])
})

test('doctor prints a browser that is on its way and a missing list of profiles', async () => {
  const status = { ...RUNNING, browser: { status: 'installing', progress: 0.429 } }
  const none = await run({ answers: [UNAUTHORIZED, json(200, status), json(200, { profiles: [] })] })
  assert.deepEqual(none.lines.slice(-2), ['Browser: installing, 42 percent', 'Profiles: none'])
  const broken = await run({ answers: [UNAUTHORIZED, json(200, status), json(500)] })
  assert.deepEqual([broken.isReached, broken.last], [true, 'Profiles: the list did not arrive.'])
})

test('a container is known by its mark or its control group', () => {
  const place = (there: boolean, cgroup?: string) =>
    isContainer({
      exists: (path) => there && path === '/.dockerenv',
      readFile: (path) => {
        if (cgroup === undefined || path !== '/proc/1/cgroup') throw new Error('missing')
        return cgroup
      },
    })
  assert.equal(place(true), true)
  for (const word of ['docker', 'containerd', 'kubepods']) assert.equal(place(false, `0::/${word}/1234\n`), true)
  assert.equal(place(false, '0::/init.scope\n'), false)
  assert.equal(place(false), false)
})
