import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { tempDir } from '../helpers/cleanup.ts'
import { configureMessage, EngineProcess } from '../helpers/engine-process.ts'
import { TOKEN } from '../helpers/environment.ts'
import { processesWith } from '../helpers/wait.ts'

const NEW_TOKEN = 'new-token-9876543210-9876543210-9876543210'

test('the token never leaves the engine', async (t) => {
  const dataDir = tempDir(t)
  const engine = new EngineProcess(t)
  const configure = configureMessage(dataDir)
  // Damaged in ways that make a JSON parser quote the line, then wrong in a single field.
  engine.write(`${JSON.stringify(configure).slice(0, -1)}\n`)
  engine.write(`${TOKEN}\n`)
  engine.write(`${JSON.stringify(configure).replace('"protocol"', TOKEN)}\n`)
  assert.equal((await engine.command({ ...configure, id: '1', port: TOKEN })).ok, false)
  assert.equal((await engine.command({ ...configure, id: '2', type: TOKEN })).ok, false)
  await engine.configure(dataDir)
  assert.ok((await engine.command({ type: 'settings.update', id: '3', token: NEW_TOKEN })).ok)
  assert.equal((await engine.command({ type: 'profiles.list', id: '4', token: TOKEN })).ok, true)

  const ownLine = processesWith('').find((line) => Number.parseInt(line, 10) === engine.pid) ?? ''
  assert.ok(ownLine.includes('main.ts'), 'the engine is in the process list')
  engine.send({ type: 'shutdown', id: '5' })
  await engine.exited

  assert.equal(engine.stderr.match(/was ignored/g)?.length, 3)
  for (const output of [engine.stdout, engine.stderr, ownLine]) {
    assert.ok(!output.includes(TOKEN) && !output.includes(NEW_TOKEN))
    // Error messages of JSON.parse quote only the start of a line.
    assert.ok(!output.includes(TOKEN.slice(0, 10)))
  }
})

test('a short token is refused', async (t) => {
  const dataDir = tempDir(t)
  const engine = new EngineProcess(t)
  const reply = await engine.command(configureMessage(dataDir, { token: 'only-31-characters-long-token-x' }))
  assert.ok(!reply.ok && reply.error.code === 'bad_request')
  // The engine still waits for valid settings.
  await engine.command(configureMessage(dataDir, { id: 'again' }))
  assert.ok((await engine.reply('again')).ok)
  const update = await engine.command({ type: 'settings.update', id: '2', token: 'short' })
  assert.ok(!update.ok && update.error.code === 'bad_request')
})

test('a standalone engine never prints the token it created', async (t) => {
  const dataDir = tempDir(t)
  const engine = new EngineProcess(t, { args: ['--standalone', '--data-dir', dataDir] })
  await engine.state()
  engine.child.kill('SIGTERM')
  await engine.exited
  const token = readFileSync(join(dataDir, 'api-token'), 'utf8').trim()
  assert.ok(token.length >= 32)
  assert.ok(!engine.stdout.includes(token) && !engine.stderr.includes(token))
})
