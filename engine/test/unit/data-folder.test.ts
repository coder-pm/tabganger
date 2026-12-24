import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { tempDir } from '../helpers/cleanup.ts'
import { FakeDriver } from '../helpers/fake-driver.ts'
import { TestEngine } from '../helpers/in-process.ts'

for (const managed of [true, false]) {
  const mode = managed ? 'managed' : 'standalone'

  test(`a ${mode} engine leaves a folder with other files as it was`, async (t) => {
    const dataDir = tempDir(t)
    chmodSync(dataDir, 0o755)
    mkdirSync(join(dataDir, 'tmp'))
    writeFileSync(join(dataDir, 'tmp', 'thesis.txt'), 'precious')
    writeFileSync(join(dataDir, 'notes.txt'), 'precious')
    await assert.rejects(new TestEngine(t, new FakeDriver(), dataDir, { managed }).start(), (error: Error) => {
      assert.equal((error as Error & { code: string }).code, 'data_dir_unusable')
      assert.ok(error.message.includes(dataDir) && error.message.includes('other files'))
      return true
    })
    assert.deepEqual(readdirSync(dataDir).sort(), ['notes.txt', 'tmp'])
    assert.equal(readFileSync(join(dataDir, 'notes.txt'), 'utf8'), 'precious')
    assert.equal(readFileSync(join(dataDir, 'tmp', 'thesis.txt'), 'utf8'), 'precious')
    assert.equal(statSync(dataDir).mode & 0o777, 0o755)
  })

  test(`a ${mode} engine takes a missing, an empty and its own folder`, async (t) => {
    const root = tempDir(t)
    mkdirSync(join(root, 'empty'))
    for (const dataDir of [join(root, 'missing'), join(root, 'empty')]) {
      const first = await new TestEngine(t, new FakeDriver(), dataDir, { managed }).start()
      await first.create('work')
      await first.engine.stop()
      writeFileSync(join(dataDir, 'notes.txt'), 'x')
      const second = await new TestEngine(t, new FakeDriver(), dataDir, { managed }).start()
      assert.equal(second.state.profiles.length, 1)
    }
  })
}

test('files that can be there before the first start do not make a folder foreign', async (t) => {
  const dataDir = tempDir(t)
  for (const name of ['api-token', 'my-token', '.DS_Store']) writeFileSync(join(dataDir, name), 'x')
  mkdirSync(join(dataDir, 'browsers'))
  await new TestEngine(t, new FakeDriver(), dataDir, { tokenFile: join(dataDir, 'my-token') }).start()
})

const FOLDERS = ['profiles', 'tmp', 'browsers']
const FILES = ['managed', 'engine.pid', 'engine.lock.db', 'profiles.json', 'profiles.json.tmp', 'activity.log', 'activity.log.1']
for (const name of [...FOLDERS, ...FILES]) {
  test(`a link named ${name} is refused and its target stays as it was`, async (t) => {
    const root = tempDir(t)
    const dataDir = join(root, 'data')
    const target = join(root, 'target')
    mkdirSync(dataDir)
    if (FOLDERS.includes(name)) {
      mkdirSync(target, { mode: 0o755 })
      writeFileSync(join(target, 'notes.txt'), 'precious')
    } else {
      writeFileSync(target, 'precious')
    }
    symlinkSync(target, join(dataDir, name))
    // A file of an earlier run, so that only the link is wrong.
    if (name !== 'profiles.json') writeFileSync(join(dataDir, 'profiles.json'), '{"version":1,"profiles":[],"deleting":[]}')
    await assert.rejects(new TestEngine(t, new FakeDriver(), dataDir, { managed: true }).start(), (error: Error) => {
      assert.equal((error as Error & { code: string }).code, 'data_dir_unusable')
      assert.ok(error.message.includes(` ${name}.`), error.message)
      return true
    })
    const file = FOLDERS.includes(name) ? join(target, 'notes.txt') : target
    assert.equal(readFileSync(file, 'utf8'), 'precious')
    if (FOLDERS.includes(name)) assert.equal(statSync(target).mode & 0o777, 0o755)
  })
}

test('a link that points nowhere still marks a folder of the app', async (t) => {
  const dataDir = tempDir(t)
  symlinkSync('/nonexistent/x', join(dataDir, 'managed'))
  await assert.rejects(new TestEngine(t, new FakeDriver(), dataDir).start(), { code: 'data_dir_managed' })
})
