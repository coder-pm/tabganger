import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import { onCleanup, tempDir } from '../helpers/cleanup.ts'
import { EngineProcess } from '../helpers/engine-process.ts'
import { browsersIn, isAlive, processesWith, waitFor } from '../helpers/wait.ts'

interface Running {
  dataDir: string
  parentPid: number
  enginePid: number
  browserPid: number
}

async function startApp(t: TestContext): Promise<Running> {
  const root = tempDir(t)
  const dataDir = join(root, 'data')
  // A killed browser can't remove its own temporary files. Here they go with the test's folder.
  const tmp = join(root, 't')
  mkdirSync(tmp)
  const parent = spawn(process.execPath, [join(import.meta.dirname, 'app-parent.ts'), dataDir], {
    env: { ...process.env, TMPDIR: tmp },
  })
  let stdout = ''
  let stderr = ''
  parent.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk))
  parent.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk))
  onCleanup(t, () => {
    for (const line of processesWith(dataDir)) {
      try {
        process.kill(Number.parseInt(line, 10), 'SIGKILL')
      } catch {
        // It ended between the listing and the kill.
      }
    }
    parent.kill('SIGKILL')
  })
  await waitFor('the open profile', () => {
    if (parent.exitCode !== null) throw new Error(stderr)
    return stdout.endsWith('\n')
  })
  const pids = JSON.parse(stdout) as { enginePid: number; browserPid: number }
  assert.ok(parent.pid && isAlive(pids.enginePid) && isAlive(pids.browserPid))
  assert.equal(browsersIn(dataDir).length, 1)
  return { dataDir, parentPid: parent.pid, ...pids }
}

async function assertNothingLeft({ dataDir, enginePid, browserPid }: Running, t: TestContext): Promise<void> {
  await waitFor('the engine to end', () => !isAlive(enginePid), 10_000)
  await waitFor('the browser to end', () => !isAlive(browserPid), 5_000)
  await waitFor('every helper process to end', () => processesWith(`${dataDir}/profiles`).length === 0, 5_000)
  const next = new EngineProcess(t, { overrides: { lockWaitMs: 0 } })
  await next.configure(dataDir)
}

test('killing the app ends the engine and the browser and frees the lock', async (t) => {
  const running = await startApp(t)
  process.kill(running.parentPid, 'SIGKILL')
  await assertNothingLeft(running, t)
})

test('killing the engine ends the browser and frees the lock', async (t) => {
  const running = await startApp(t)
  process.kill(running.enginePid, 'SIGKILL')
  await assertNothingLeft(running, t)
})
