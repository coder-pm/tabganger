import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import type { ProfileView } from '../../src/protocol.ts'
import type { RunOverrides } from '../../src/run.ts'
import { onCleanup, tempDir } from '../helpers/cleanup.ts'
import { configureMessage, EngineProcess, FAKE_ENGINE } from '../helpers/engine-process.ts'
import { TOKEN } from '../helpers/environment.ts'

const CLEAN = { code: 0, signal: null }

test('the app configures the engine, creates a profile and shuts it down', async (t) => {
  const dataDir = tempDir(t)
  const engine = new EngineProcess(t)
  assert.deepEqual(await engine.command(configureMessage(dataDir)), {
    type: 'reply',
    id: 'configure',
    ok: true,
    result: { version: '0.1.0', protocol: 1, dataDir },
  })
  await engine.state()
  assert.deepEqual(engine.messages.map((message) => message.type), ['reply', 'state'])

  const created = await engine.command({ type: 'profiles.create', id: '2', name: 'work' })
  assert.ok(created.ok)
  assert.equal((created.result.profile as ProfileView).name, 'work')
  await engine.state((state) => state.profiles.length === 1)
  assert.ok(readdirSync(dataDir).includes('managed'))

  assert.ok((await engine.command({ type: 'shutdown', id: '3' })).ok)
  assert.deepEqual(await engine.exited, CLEAN)
  assert.equal(engine.messages.at(-1)?.type, 'reply')
  assert.ok(!readdirSync(dataDir).includes('engine.pid'))

  // The list is still there for the next engine.
  const next = new EngineProcess(t)
  await next.configure(dataDir)
  assert.equal((await next.state()).profiles[0]?.name, 'work')
})

test('the engine exits when stdin closes and drops half a line', async (t) => {
  const dataDir = tempDir(t)
  const engine = new EngineProcess(t)
  await engine.configure(dataDir)
  engine.write('{"type":"profiles.create","id":"2","name":"work"}')
  engine.child.stdin.end()
  assert.deepEqual(await engine.exited, CLEAN)
  assert.ok(!readdirSync(dataDir).includes('profiles.json'))
})

test('the engine exits cleanly when every pipe breaks at once', async (t) => {
  const engine = new EngineProcess(t)
  const dataDir = tempDir(t)
  await engine.configure(dataDir)
  // Its reply finds a broken pipe.
  engine.send({ type: 'profiles.create', id: '2', name: 'work' })
  engine.child.stdout.destroy()
  engine.child.stderr.destroy()
  engine.child.stdin.destroy()
  assert.deepEqual(await engine.exited, CLEAN)
})

test('a broken stdout alone ends the engine', async (t) => {
  const engine = new EngineProcess(t)
  await engine.configure(tempDir(t))
  engine.child.stdout.destroy()
  engine.send({ type: 'profiles.list', id: '2' })
  assert.deepEqual(await engine.exited, CLEAN)
})

for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
  test(`${signal} ends the engine with code 0`, async (t) => {
    const engine = new EngineProcess(t)
    await engine.configure(tempDir(t))
    engine.child.kill(signal)
    assert.deepEqual(await engine.exited, CLEAN)
  })
}

test('no configure in time is fatal', async (t) => {
  const engine = new EngineProcess(t, { overrides: { configureWaitMs: 300 } })
  assert.deepEqual(await engine.exited, { code: 3, signal: null })
  assert.equal(engine.fatal?.code, 'configure_missing')
})

for (const [what, fields] of [
  ['2', { protocol: 2 }],
  ['2 without a port', { protocol: 2, port: undefined }],
  ['"2"', { protocol: '2' }],
] as const) {
  test(`another protocol version is fatal: ${what}`, async (t) => {
    const engine = new EngineProcess(t)
    engine.send(configureMessage(tempDir(t), fields))
    assert.deepEqual(await engine.exited, { code: 3, signal: null })
    assert.equal(engine.fatal?.code, 'protocol_unsupported')
    assert.equal(engine.messages.length, 1)
  })
}

test('invalid input gets the documented answer and the engine goes on', async (t) => {
  const engine = new EngineProcess(t)
  const code = async (message: Record<string, unknown> & { id: string }): Promise<unknown> => {
    const reply = await engine.command(message)
    return reply.ok ? 'ok' : reply.error.code
  }
  engine.write('this is not json\n{"type":"shutdown"}\n')
  assert.equal(await code({ type: 'profiles.list', id: '1' }), 'not_configured')
  assert.equal(await code({ type: 'profile.open', id: '2' }), 'not_configured')
  assert.equal(await code({ type: 'configure', id: '3' }), 'bad_request')
  await engine.configure(tempDir(t))
  assert.equal(await code({ type: 'configure', id: '4' }), 'already_configured')
  assert.equal(await code({ type: 'profile.open', id: '5' }), 'bad_request')
  assert.equal(await code({ type: 'nonsense', id: '6' }), 'unknown_command')
  assert.equal(await code({ type: 'profiles.list', id: '7' }), 'ok')
  assert.match(engine.stderr, /ignored bytes=16\n/)
  assert.equal(engine.messages.filter((message) => message.type === 'reply').length, 8)
})

test('a line over 1 MB is fatal for a managed engine', async (t) => {
  const engine = new EngineProcess(t)
  await engine.configure(tempDir(t))
  engine.write('x'.repeat(1024 * 1024 + 1))
  assert.deepEqual(await engine.exited, { code: 3, signal: null })
  assert.equal(engine.fatal?.code, 'line_too_long')
})

test('a standalone engine drops a line over 1 MB, survives a closed stdin and stops on SIGTERM', async (t) => {
  const dataDir = tempDir(t)
  const engine = new EngineProcess(t, { args: ['--standalone', '--data-dir', dataDir] })
  await engine.state()
  const tokenFile = join(dataDir, 'api-token')
  const startLines = engine.stderr.split('\n').filter((line) => line.includes(tokenFile))
  assert.equal(startLines.length, 1)
  assert.ok(startLines[0]?.includes(`dataFolder=${dataDir}`))
  assert.ok(!engine.stderr.includes(readFileSync(tokenFile, 'utf8').trim()))

  engine.write(`${'x'.repeat(1024 * 1024 + 1)}\n`)
  engine.child.stdin.end('{"type":"profiles.create","id":"1","name":"work"}\n')
  assert.ok((await engine.reply('1')).ok)
  // A managed engine would be gone by now.
  await sleep(300)
  assert.equal(engine.child.exitCode, null)
  engine.child.kill('SIGTERM')
  assert.deepEqual(await engine.exited, CLEAN)
})

test('standalone refuses a data folder that the app uses', async (t) => {
  const dataDir = tempDir(t)
  const app = new EngineProcess(t)
  await app.configure(dataDir)
  app.child.stdin.end()
  await app.exited

  const engine = new EngineProcess(t, { args: ['--standalone', '--data-dir', dataDir] })
  assert.deepEqual(await engine.exited, { code: 2, signal: null })
  assert.equal(engine.fatal?.code, 'data_dir_managed')
  assert.ok(!readdirSync(dataDir).includes('api-token'))
})

for (const flags of [['--approve', 'allow'], ['--no-browser-sandbox'], ['--browsers-dir', '/tmp'], ['--token-file', '/tmp/x']]) {
  test(`a managed engine refuses ${flags[0]}`, async (t) => {
    const engine = new EngineProcess(t, { args: flags })
    assert.deepEqual(await engine.exited, { code: 2, signal: null })
    assert.match(engine.stderr, /^Usage:/)
    assert.equal(engine.stdout, '')
  })
}

test('a corrupt profile list is fatal and left untouched', async (t) => {
  const dataDir = tempDir(t)
  const file = join(dataDir, 'profiles.json')
  writeFileSync(file, '{"version":1,')
  const engine = new EngineProcess(t)
  engine.send(configureMessage(dataDir))
  assert.deepEqual(await engine.exited, { code: 2, signal: null })
  assert.equal(engine.fatal?.code, 'profiles_corrupt')
  assert.ok(engine.fatal?.message.includes(file))
  assert.equal(readFileSync(file, 'utf8'), '{"version":1,')
})

test('a data folder that can not be used is fatal', async (t) => {
  const dataDir = tempDir(t)
  mkdirSync(join(dataDir, 'engine.lock.db'))
  const engine = new EngineProcess(t)
  engine.send(configureMessage(dataDir, { token: TOKEN }))
  assert.deepEqual(await engine.exited, { code: 2, signal: null })
  assert.equal(engine.fatal?.code, 'data_dir_unusable')
})

test('a standalone engine creates no token in a folder with other files', async (t) => {
  const dataDir = tempDir(t)
  writeFileSync(join(dataDir, 'notes.txt'), 'x')
  const engine = new EngineProcess(t, { args: ['--standalone', '--data-dir', dataDir] })
  assert.deepEqual(await engine.exited, { code: 2, signal: null })
  assert.equal(engine.fatal?.code, 'data_dir_unusable')
  assert.deepEqual(readdirSync(dataDir), ['notes.txt'])
})

test('a standalone engine says that a data folder that is no folder can not be used', async (t) => {
  const file = join(tempDir(t), 'file')
  writeFileSync(file, '')
  for (const dataDir of [file, join(file, 'below')]) {
    const engine = new EngineProcess(t, { args: ['--standalone', '--data-dir', dataDir] })
    assert.deepEqual(await engine.exited, { code: 2, signal: null })
    assert.equal(engine.fatal?.code, 'data_dir_unusable')
    assert.ok(engine.fatal.message.includes(`can't use the data folder ${dataDir}.`))
  }
})

test('a capture folder inside the data folder is refused at the start', async (t) => {
  const dataDir = tempDir(t)
  const captureDir = join(dataDir, 'captures')
  const alone = new EngineProcess(t, { args: ['--standalone', '--data-dir', dataDir, '--capture-dir', captureDir] })
  assert.deepEqual(await alone.exited, { code: 2, signal: null })
  assert.match(alone.fatal?.message ?? '', /--capture-dir/)

  // The app can send better settings.
  const managed = new EngineProcess(t)
  const folder = tempDir(t)
  const reply = await managed.command({ ...configureMessage(folder), captureDir: join(folder, 'captures'), id: '1' })
  assert.ok(!reply.ok && reply.error.code === 'bad_request')
  await managed.configure(folder, { captureDir: join(tempDir(t), 'captures') })
})

test('a standalone engine starts again with its token file inside the data folder', async (t) => {
  const dataDir = tempDir(t)
  const args = ['--standalone', '--data-dir', dataDir, '--token-file', join(dataDir, 'my-token')]
  for (let n = 0; n < 2; n++) {
    const engine = new EngineProcess(t, { args })
    await engine.state()
    engine.child.kill('SIGTERM')
    assert.deepEqual(await engine.exited, CLEAN)
  }
})

test('a data folder that became read-only does not hold up the stop', async (t) => {
  const dataDir = tempDir(t)
  const engine = new EngineProcess(t)
  await engine.configure(dataDir)
  chmodSync(dataDir, 0o500)
  onCleanup(t, () => chmodSync(dataDir, 0o700))
  const started = Date.now()
  assert.ok((await engine.command({ type: 'shutdown', id: '2' })).ok)
  assert.deepEqual(await engine.exited, CLEAN)
  assert.ok(Date.now() - started < 3_000)
  assert.match(engine.stderr, /engine\.pid was not removed/)
})

/** A managed engine with a fake browser and one open profile. */
async function openFake(t: TestContext, browser: string, overrides: RunOverrides = {}): Promise<EngineProcess> {
  const engine = new EngineProcess(t, {
    script: FAKE_ENGINE,
    args: [JSON.stringify(overrides)],
    env: { TEST_BROWSER: browser },
  })
  await engine.configure(tempDir(t))
  engine.send({ type: 'profile.open', id: 'open', profileId: await engine.create('work') })
  return engine
}

test('an engine with a browser that can not be killed ends itself with SIGKILL', async (t) => {
  const engine = await openFake(t, 'stuck', { closeLimitMs: 100 })
  assert.ok((await engine.reply('open')).ok)
  assert.ok((await engine.command({ type: 'shutdown', id: '2' })).ok)
  assert.deepEqual(await engine.exited, { code: null, signal: 'SIGKILL' })
  assert.doesNotMatch(engine.stderr, /took too long/)
})

test('an error during the shutdown ends the engine at once with code 1', async (t) => {
  const engine = await openFake(t, 'broken')
  assert.ok((await engine.reply('open')).ok)
  const started = Date.now()
  engine.child.stdin.end()
  assert.deepEqual(await engine.exited, { code: 1, signal: null })
  assert.ok(Date.now() - started < 3_000)
  assert.match(engine.stderr, /the shutdown failed error=Error\n/)
})

test('a shutdown that takes too long ends with SIGKILL', async (t) => {
  const engine = await openFake(t, 'stuck', { shutdownLimitMs: 300 })
  assert.ok((await engine.reply('open')).ok)
  const started = Date.now()
  engine.child.stdin.end()
  assert.deepEqual(await engine.exited, { code: null, signal: 'SIGKILL' })
  assert.ok(Date.now() - started < 3_000)
  assert.match(engine.stderr, /the shutdown took too long/)
})

test('an uncaught exception ends the engine with code 1 and its message stays out of the log', async (t) => {
  const engine = await openFake(t, 'crash')
  assert.deepEqual(await engine.exited, { code: 1, signal: null })
  assert.match(engine.stderr, /error crash error=Error at=/)
  assert.ok(!engine.stderr.includes('secret-in-message'))
})

test('a command that still runs at the shutdown gets its reply', async (t) => {
  const engine = await openFake(t, 'slow')
  await engine.state((state) => state.profiles[0]?.status === 'starting')
  engine.child.stdin.end()
  assert.deepEqual(await engine.exited, CLEAN)
  const reply = await engine.reply('open')
  assert.ok(!reply.ok && reply.error.code === 'shutting_down')
})

test('a command that ends after the limit for browsers still gets its reply', async (t) => {
  const engine = await openFake(t, 'late', { closeLimitMs: 100 })
  assert.ok((await engine.reply('open')).ok)
  const [profile] = (await engine.state((state) => state.profiles[0]?.status === 'running')).profiles
  engine.send({ type: 'profile.close', id: 'close', profileId: profile?.id })
  engine.child.stdin.end()
  assert.deepEqual(await engine.exited, { code: null, signal: 'SIGKILL' })
  assert.ok((await engine.reply('close')).ok)
})

test('a stray console.log does not reach stdout', async (t) => {
  const engine = await openFake(t, 'console')
  assert.ok((await engine.reply('open')).ok)
  assert.match(engine.stderr, /^a stray line$/m)
  assert.ok(!engine.stdout.includes('a stray line'))
})

const STANDALONE = ['--standalone', '--port', '7719', '--downloads-dir', '/tmp/my-downloads', '--data-dir']
for (const [what, flags, sandbox] of [
  ['a managed engine', null, true],
  ['a standalone engine', [], true],
  ['a standalone engine with --no-browser-sandbox', ['--no-browser-sandbox'], false],
] as const) {
  test(`${what} passes its settings on to the browser and shows its port`, async (t) => {
    const dataDir = tempDir(t)
    const args = flags ? [...STANDALONE, dataDir, ...flags] : []
    const engine = new EngineProcess(t, { script: FAKE_ENGINE, args: ['{}', ...args] })
    if (!flags) await engine.configure(dataDir, { port: 7719, downloadsDir: '/tmp/my-downloads' })
    assert.equal((await engine.state()).api.port, 7719)

    const id = await engine.create('work')
    assert.ok((await engine.command({ type: 'profile.open', id: '2', profileId: id })).ok)
    assert.deepEqual(JSON.parse(/^launch (.+)$/m.exec(engine.stderr)?.[1] ?? ''), {
      userDataDir: join(dataDir, 'profiles', id),
      downloadsDir: '/tmp/my-downloads',
      sandbox,
      keychain: 'mock',
      headless: false,
      browser: 'own',
    })
  })
}
