import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import { onCleanup, tempDir } from '../helpers/cleanup.ts'
import { EngineProcess } from '../helpers/engine-process.ts'
import { isAlive, waitFor } from '../helpers/wait.ts'

/** Sends the start of a large file and then a few bytes at a time. */
async function slowServer(t: TestContext): Promise<string> {
  const server = createServer((_request, response) => {
    response.setHeader('Content-Length', 100_000_000)
    response.write(Buffer.alloc(11_000_000))
    const timer = setInterval(() => response.write('x'), 100)
    response.on('close', () => clearInterval(timer))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  onCleanup(t, () => {
    server.close()
    server.closeAllConnections()
  })
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

/** The processes a process has started, and theirs. */
function descendants(pid: number): number[] {
  const all = execFileSync('ps', ['-ax', '-o', 'pid=,ppid='], { encoding: 'utf8' })
    .trim()
    .split('\n')
    .map((line) => line.trim().split(/\s+/).map(Number))
  const below = (parent: number): number[] =>
    all.flatMap(([child = 0, of]) => (of === parent ? [child, ...below(child)] : []))
  return below(pid)
}

for (const [how, end] of [
  ['SIGKILL of the engine', (engine: EngineProcess) => engine.child.kill('SIGKILL')],
  ['a normal stop', (engine: EngineProcess) => engine.child.stdin.end()],
] as const) {
  test(`${how} during the browser download leaves no install process`, async (t) => {
    const engine = new EngineProcess(t, {
      script: join(import.meta.dirname, '../helpers/installing-engine.ts'),
      env: { TEST_DOWNLOAD_HOST: await slowServer(t) },
    })
    await engine.configure(tempDir(t))
    assert.ok((await engine.command({ type: 'browser.install', id: '2' })).ok)
    await engine.state((state) => (state.browser.progress ?? 0) >= 0.1)
    // The wrapper, the install command and the download it started. ps itself is a child of the test.
    const pids = descendants(engine.pid)
    assert.equal(pids.length, 3)
    onCleanup(t, () => {
      for (const pid of pids) if (isAlive(pid)) process.kill(pid, 'SIGKILL')
    })
    end(engine)
    await engine.exited
    await waitFor('the install processes to end', () => !pids.some(isAlive), 2_000)
  })
}
