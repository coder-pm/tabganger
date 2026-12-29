import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import type { RunOverrides } from '../../src/run.ts'
import { onCleanup, setEnvironment, tempDir } from '../helpers/cleanup.ts'
import { EngineProcess } from '../helpers/engine-process.ts'
import { BROWSERS_DIR, SANDBOX } from '../helpers/environment.ts'
import { browsersIn, processesWith, waitFor } from '../helpers/wait.ts'

interface Hung {
  engine: EngineProcess
  dataDir: string
}

async function start(t: TestContext, browsersDir: string, limits: RunOverrides): Promise<Hung> {
  const root = tempDir(t)
  const dataDir = join(root, 'data')
  // A killed browser can't remove its own temporary files. Here they go with the test's folder.
  const tmp = join(root, 't')
  mkdirSync(tmp)
  onCleanup(t, () => {
    for (const line of processesWith(dataDir)) process.kill(Number.parseInt(line, 10), 'SIGKILL')
  })
  const engine = new EngineProcess(t, {
    overrides: { sandbox: SANDBOX, browsersDir, ...limits },
    env: { TMPDIR: tmp },
  })
  await engine.configure(dataDir)
  return { engine, dataDir }
}

async function assertNothingLeft({ dataDir }: Hung, t: TestContext): Promise<void> {
  await waitFor('every browser process to end', () => processesWith(`${dataDir}/profiles`).length === 0, 2_000)
  const next = new EngineProcess(t, { overrides: { lockWaitMs: 0 } })
  await next.configure(dataDir)
}

for (const [what, limits, exit] of [
  ['the limit for browsers', { closeLimitMs: 1_000 }, { code: 0, signal: null }],
  ['the limit for the whole shutdown', { closeLimitMs: 60_000, shutdownLimitMs: 1_000 }, { code: null, signal: 'SIGKILL' }],
] as const) {
  test(`a browser that hangs is killed at ${what}`, async (t) => {
    const hung = await start(t, BROWSERS_DIR, limits)
    const { engine, dataDir } = hung
    assert.ok((await engine.command({ type: 'profile.open', id: '2', profileId: await engine.create('work') })).ok)
    const { profiles } = await engine.state((state) => state.profiles[0]?.status === 'running')
    assert.ok(profiles[0]?.pid)
    assert.equal(browsersIn(dataDir).length, 1)
    process.kill(profiles[0].pid, 'SIGSTOP')
    engine.send({ type: 'shutdown', id: '3' })
    assert.deepEqual(await engine.exited, exit)
    if (exit.code === 0) assert.ok((await engine.reply('3')).ok)
    await assertNothingLeft(hung, t)
  })
}

test('a browser that hangs gets the signal to end and is killed when its profile is closed', {
  skip: process.platform === 'win32' && 'Windows has no signal that stops a process',
}, async (t) => {
  const hung = await start(t, BROWSERS_DIR, {})
  const { engine, dataDir } = hung
  const profileId = await engine.create('work')
  assert.ok((await engine.command({ type: 'profile.open', id: '2', profileId })).ok)
  const { profiles } = await engine.state((state) => state.profiles[0]?.status === 'running')
  const pid = profiles[0]?.pid
  assert.ok(pid)
  process.kill(pid, 'SIGSTOP')
  const started = Date.now()
  assert.ok((await engine.command({ type: 'profile.close', id: '3', profileId })).ok)
  const took = Date.now() - started
  assert.ok(took > 9_500 && took < 13_000, `${took} ms`)
  assert.deepEqual(engine.stderr.match(/(?<= warn ).*/g), [
    `the browser did not end when it was asked and gets the signal to end pid=${pid}`,
    `the browser did not close in time and is killed pid=${pid}`,
  ])
  await waitFor('every browser process to end', () => processesWith(`${dataDir}/profiles`).length === 0, 2_000)
  assert.ok((await engine.command({ type: 'shutdown', id: '4' })).ok)
  assert.deepEqual(await engine.exited, { code: 0, signal: null })
  await assertNothingLeft(hung, t)
})

test('a browser that hangs during its launch is killed', async (t) => {
  // Stands in for a browser that never answers and does not notice that the engine is gone.
  const browsersDir = join(tempDir(t), 'browsers')
  setEnvironment(t, { PLAYWRIGHT_BROWSERS_PATH: browsersDir })
  const executable = (await import('patchright')).chromium.executablePath()
  mkdirSync(dirname(executable), { recursive: true })
  writeFileSync(executable, '#!/bin/sh\nwhile :; do sleep 1; done\n')
  chmodSync(executable, 0o755)
  const build = join(browsersDir, relative(browsersDir, executable).split(sep)[0] ?? '')
  for (const marker of ['INSTALLATION_COMPLETE', 'DEPENDENCIES_VALIDATED']) writeFileSync(join(build, marker), '')

  const hung = await start(t, browsersDir, { closeLimitMs: 500 })
  const { engine, dataDir } = hung
  engine.send({ type: 'profile.open', id: '2', profileId: await engine.create('work') })
  await waitFor('the browser process', () => browsersIn(dataDir).length === 1)
  assert.ok((await engine.command({ type: 'shutdown', id: '3' })).ok)
  assert.deepEqual(await engine.exited, { code: 0, signal: null })
  const reply = await engine.reply('2')
  assert.ok(!reply.ok && reply.error.code === 'shutting_down')
  await assertNothingLeft(hung, t)
})
