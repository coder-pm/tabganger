import assert from 'node:assert/strict'
import { existsSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { DataLock, readOwnerPid } from '../../src/lock.ts'
import { dataPaths } from '../../src/paths.ts'
import { onCleanup, tempDir } from '../helpers/cleanup.ts'

test('the file with the process id is private and goes before the lock is free', async (t) => {
  const { lockFile, pidFile } = dataPaths(tempDir(t))
  const lock = await DataLock.acquire(lockFile, pidFile, 0)
  assert.ok(lock)
  assert.equal(readOwnerPid(pidFile), process.pid)
  assert.equal(statSync(pidFile).mode & 0o777, 0o600)

  // eslint-disable-next-line @typescript-eslint/unbound-method
  const { close } = DatabaseSync.prototype
  const isThere: boolean[] = []
  t.mock.method(DatabaseSync.prototype, 'close', function (this: DatabaseSync) {
    isThere.push(existsSync(pidFile))
    close.call(this)
  })
  lock.release()
  assert.deepEqual(isThere, [false])
})

test('a lock file that is no database is an error and does not count as taken', async (t) => {
  const { lockFile, pidFile } = dataPaths(tempDir(t))
  writeFileSync(lockFile, 'x'.repeat(4_096))
  // A lock that is taken gives null.
  await assert.rejects(async () => {
    const lock = await DataLock.acquire(lockFile, pidFile, 0)
    onCleanup(t, () => lock?.release())
  }, /not a database/)
})

test('only a positive whole number is a process id', (t) => {
  const file = join(tempDir(t), 'engine.pid')
  assert.equal(readOwnerPid(file), null)
  for (const [text, pid] of [['', null], ['0', null], ['-1', null], ['1.5', null], ['x', null], ['12 13', null], ['42\n', 42]] as const) {
    writeFileSync(file, text)
    assert.equal(readOwnerPid(file), pid, JSON.stringify(text))
  }
})
