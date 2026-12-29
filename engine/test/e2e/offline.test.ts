import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import { startActing } from '../helpers/acting.ts'
import { onCleanup, tempDir } from '../helpers/cleanup.ts'
import { EngineProcess } from '../helpers/engine-process.ts'
import { BROWSERS_DIR, SANDBOX } from '../helpers/environment.ts'

// Written out here, because an import of offline.ts would load it. These tests have to fail when environment.ts does not.
const OFFLINE =
  '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE localhost , EXCLUDE *.localhost , EXCLUDE 127.0.0.1 , EXCLUDE [::1]'

function assertOffline(pid: number | null | undefined): void {
  assert.ok(pid)
  const line = execFileSync('ps', ['-ww', '-o', 'args=', '-p', String(pid)], { encoding: 'utf8' })
  assert.match(line, / --user-data-dir=/)
  assert.ok(line.includes(` ${OFFLINE}`), line)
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

/** A web server on 127.0.0.1. Returns its port and the hosts that it was asked for. */
async function listen(t: TestContext): Promise<{ port: number; hosts: Array<string | undefined> }> {
  const hosts: Array<string | undefined> = []
  const server = createServer((request, response) => {
    hosts.push(request.headers.host)
    response.end()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  onCleanup(t, () => {
    server.close()
    server.closeAllConnections()
  })
  return { port: (server.address() as AddressInfo).port, hosts }
}

test('a page reaches this computer by its names and no host outside', async (t) => {
  const { port, hosts } = await listen(t)
  const page = await (await startActing(t)).open('/')
  const ask = (host: string): Promise<string> =>
    page.evaluate<string>(`fetch('http://${host}:${port}/', { mode: 'no-cors' }).then(() => 'answered', () => 'failed')`)
  // The last name is one that nobody can have.
  assert.deepEqual([await ask('localhost'), await ask('127.0.0.1'), await ask('name.outside.invalid')], ['answered', 'answered', 'failed'])
  assert.deepEqual(hosts, [`localhost:${port}`, `127.0.0.1:${port}`])
})
