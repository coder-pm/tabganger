import assert from 'node:assert/strict'
import { test } from 'node:test'
import { tempDir } from '../helpers/cleanup.ts'
import { configureMessage, EngineProcess } from '../helpers/engine-process.ts'

test('a second engine on the same folder waits and is then refused', async (t) => {
  const dataDir = tempDir(t)
  const owner = new EngineProcess(t)
  await owner.configure(dataDir)

  const second = new EngineProcess(t, { overrides: { lockWaitMs: 1_000 } })
  const started = Date.now()
  second.send(configureMessage(dataDir))
  assert.deepEqual(await second.exited, { code: 2, signal: null })
  assert.ok(Date.now() - started >= 1_000)
  assert.equal(second.fatal?.code, 'data_dir_in_use')
  assert.ok(second.fatal?.message.includes(`process ${owner.pid}`))
  assert.ok((await owner.command({ type: 'profiles.list', id: '2' })).ok)
})

test('a waiting engine takes over when the owner stops', async (t) => {
  const dataDir = tempDir(t)
  const owner = new EngineProcess(t)
  await owner.configure(dataDir)
  const second = new EngineProcess(t)
  second.send(configureMessage(dataDir))
  // Answered while it waits, so the wait has begun.
  assert.equal((await second.command({ type: 'configure', id: '2' })).ok, false)
  owner.child.stdin.end()
  await owner.exited
  assert.ok((await second.reply('configure')).ok)
})

test('a waiting engine can be stopped', async (t) => {
  const dataDir = tempDir(t)
  const owner = new EngineProcess(t)
  await owner.configure(dataDir)
  const second = new EngineProcess(t)
  second.send(configureMessage(dataDir))
  second.send({ type: 'shutdown', id: '2' })
  assert.deepEqual(await second.exited, { code: 0, signal: null })
  const reply = second.messages.find((message) => message.type === 'reply' && message.id === 'configure')
  assert.ok(reply?.type === 'reply' && !reply.ok && reply.error.code === 'shutting_down')
})

test('the lock is free right after SIGKILL of the owner', async (t) => {
  const dataDir = tempDir(t)
  const owner = new EngineProcess(t)
  await owner.configure(dataDir)
  owner.child.kill('SIGKILL')
  await owner.exited
  // No wait at all: the first try must succeed.
  const next = new EngineProcess(t, { overrides: { lockWaitMs: 0 } })
  await next.configure(dataDir)
})
