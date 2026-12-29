import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import type { RequestListener, Server } from 'node:http'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { startActing } from '../helpers/acting.ts'
import { onCleanup, tempDir } from '../helpers/cleanup.ts'
import { EngineProcess } from '../helpers/engine-process.ts'
import { BROWSERS_DIR, SANDBOX } from '../helpers/environment.ts'
import { waitFor } from '../helpers/wait.ts'

// Written out here, because an import of offline.ts would load it. These tests have to fail when environment.ts does not.
const OFFLINE = [
  '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE localhost , EXCLUDE *.localhost , EXCLUDE 127.0.0.1',
  '--no-proxy-server',
]

function assertOffline(pid: number | null | undefined): void {
  assert.ok(pid)
  const line = ` ${execFileSync('ps', ['-ww', '-o', 'args=', '-p', String(pid)], { encoding: 'utf8' }).trim()} `
  assert.match(line, / --user-data-dir=/)
  for (const arg of OFFLINE) assert.ok(line.includes(` ${arg} `), `no ${arg} in${line}`)
}

/** Opens a profile in the engine, looks at its browser and ends both. */
async function checkBrowserOf(engine: EngineProcess): Promise<void> {
  const profileId = await engine.create('work')
  assert.ok((await engine.command({ type: 'profile.open', id: 'open', profileId })).ok)
  const { profiles } = await engine.state((state) => state.profiles[0]?.status === 'running')
  assertOffline(profiles[0]?.pid)
  engine.child.kill('SIGTERM')
  assert.deepEqual(await engine.exited, { code: 0, signal: null })
}

test('the browser of an engine in the test process resolves only names of this computer', async (t) => {
  const { engine, profileId } = await startActing(t)
  await engine.ok({ type: 'profile.open', profileId })
  assertOffline(engine.profile(profileId)?.pid)
})

test('the browser of an engine process with overrides resolves only names of this computer', async (t) => {
  const engine = new EngineProcess(t, { overrides: { sandbox: SANDBOX, browsersDir: BROWSERS_DIR } })
  await engine.configure(tempDir(t))
  await checkBrowserOf(engine)
})

test('the browser of an engine process from the real entry point resolves only names of this computer', async (t) => {
  const engine = new EngineProcess(t, {
    args: ['--standalone', '--data-dir', join(tempDir(t), 'data'), '--browsers-dir', BROWSERS_DIR, ...(SANDBOX ? [] : ['--no-browser-sandbox'])],
  })
  await engine.state()
  await checkBrowserOf(engine)
})

/** A web server on 127.0.0.1 with its port. */
async function serve(t: TestContext, answer: RequestListener): Promise<{ server: Server; port: number }> {
  const server = createServer(answer)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  onCleanup(t, () => {
    server.close()
    server.closeAllConnections()
  })
  return { server, port: (server.address() as AddressInfo).port }
}

test('a page reaches this computer by its names and no host outside', async (t) => {
  const hosts: Array<string | undefined> = []
  const { port } = await serve(t, (request, response) => {
    hosts.push(request.headers.host)
    response.end()
  })
  const page = await (await startActing(t)).open('/')
  const ask = (host: string): Promise<string> =>
    page.evaluate<string>(`fetch('http://${host}:${port}/', { mode: 'no-cors' }).then(() => 'answered', () => 'failed')`)
  const names = ['localhost', 'a.b.localhost', '127.0.0.1']
  for (const name of names) assert.equal(await ask(name), 'answered', name)
  assert.deepEqual(hosts, names.map((name) => `${name}:${port}`))
  // This name resolves nowhere, with or without the argument, so this shows only that nothing answers for it here.
  // That a name outside is refused rests on the argument, which the three tests above find on the browser.
  assert.equal(await ask('name.outside.invalid'), 'failed')
})

// The browser reads these variables on Linux. On macOS it takes the proxy from the system settings, so there this
// test can not fail and the tests above, which find the argument on the browser, have to do.
test('a proxy of the computer is not used', async (t) => {
  const seen: string[] = []
  const proxy = await serve(t, (request, response) => {
    seen.push(`${request.method} ${request.url}`)
    response.writeHead(502).end()
  })
  // A browser asks a proxy for an https address with CONNECT, which does not come as a normal request.
  proxy.server.on('connect', (request, socket) => {
    seen.push(`${request.method} ${request.url}`)
    socket.on('error', () => {})
    socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n')
  })
  const asked: string[] = []
  const site = await serve(t, (request, response) => {
    asked.push(request.url ?? '')
    response.setHeader('content-type', 'text/html')
    response.end(`<!doctype html><script>fetch('http://name.outside.invalid/a').catch(() => {}).then(() => fetch('/done'))</script>`)
  })
  const address = `http://127.0.0.1:${proxy.port}`
  const engine = new EngineProcess(t, {
    script: join(import.meta.dirname, '../helpers/visiting-engine.ts'),
    args: ['--standalone', '--data-dir', join(tempDir(t), 'data'), '--browsers-dir', BROWSERS_DIR, ...(SANDBOX ? [] : ['--no-browser-sandbox'])],
    env: {
      http_proxy: address,
      https_proxy: address,
      HTTP_PROXY: address,
      HTTPS_PROXY: address,
      // A list of hosts that go past the proxy would let this test pass for nothing.
      no_proxy: '',
      NO_PROXY: '',
      TEST_VISIT_URL: `http://127.0.0.1:${site.port}/`,
    },
  })
  await engine.state()
  assert.ok((await engine.command({ type: 'profile.open', id: 'open', profileId: await engine.create('work') })).ok)
  await waitFor('the end of the request to the name outside', () => asked.includes('/done'))
  // The browser makes requests of its own soon after its start.
  await sleep(2_000)
  assert.deepEqual(seen, [])
  engine.child.kill('SIGTERM')
  assert.deepEqual(await engine.exited, { code: 0, signal: null })
})
