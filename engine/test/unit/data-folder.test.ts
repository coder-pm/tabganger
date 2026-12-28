import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import { checkDataFolder } from '../../src/data-folder.ts'
import { dataPaths } from '../../src/paths.ts'
import { tempDir } from '../helpers/cleanup.ts'
import { TOKEN } from '../helpers/environment.ts'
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
  for (const name of ['api-token', '.DS_Store']) writeFileSync(join(dataDir, name), 'x')
  writeFileSync(join(dataDir, 'my-token'), `${TOKEN}\n`, { mode: 0o600 })
  mkdirSync(join(dataDir, 'browsers'))
  await new TestEngine(t, new FakeDriver(), dataDir, { tokenFile: join(dataDir, 'my-token') }).start()
})

/** A folder with a token file in it, and a link to the folder. */
function linked(t: TestContext): { real: string; link: string } {
  const root = tempDir(t)
  const [real, link] = [join(root, 'real'), join(root, 'link')]
  mkdirSync(real)
  symlinkSync(real, link)
  writeFileSync(join(real, 'my-token'), 'x')
  return { real, link }
}

for (const [what, folder, token] of [
  ['the folder is given as a link and the token file is not', 'link', 'real'],
  ['the token file is given through a link and the folder is not', 'real', 'link'],
] as const) {
  test(`a token file in the data folder is known when ${what}`, (t) => {
    const given = linked(t)
    const check = (): void => checkDataFolder(dataPaths(given[folder]), join(given[token], 'my-token'))
    check()
    writeFileSync(join(given.real, 'notes.txt'), 'x')
    assert.throws(check, /holds other files/)
  })

  test(`a link among the engine's own files is refused when ${what}`, (t) => {
    const given = linked(t)
    symlinkSync(join(given.real, 'my-token'), join(given.real, 'profiles.json'))
    assert.throws(() => checkDataFolder(dataPaths(given[folder]), join(given[token], 'my-token')), /has a symbolic link named profiles\.json\./)
  })
}

test('a link to the token file does not stand for the token file', (t) => {
  const { real } = linked(t)
  symlinkSync(join(real, 'my-token'), join(real, 'other'))
  assert.throws(() => checkDataFolder(dataPaths(real), join(real, 'my-token')), /holds other files/)
})

test('a token file that another start is writing at this moment does not make a folder foreign', (t) => {
  const { real, link } = linked(t)
  writeFileSync(join(real, 'api-token.0123456789abcdef.tmp'), 'x')
  writeFileSync(join(real, 'my-token.fedcba9876543210.tmp'), 'x')
  checkDataFolder(dataPaths(real), join(real, 'my-token'))
  checkDataFolder(dataPaths(link), join(real, 'my-token'))
})

for (const what of ['a folder', 'a symbolic link']) {
  test(`${what} with the name of an unfinished token file makes the data folder foreign`, (t) => {
    const dataDir = tempDir(t)
    const path = join(dataDir, 'api-token.0123456789abcdef.tmp')
    if (what === 'a folder') {
      mkdirSync(path)
    } else {
      const target = join(tempDir(t), 'target')
      writeFileSync(target, 'x')
      symlinkSync(target, path)
    }
    assert.throws(() => checkDataFolder(dataPaths(dataDir)), /holds other files/)
  })
}

for (const name of ['api-token.0123456789abcdef.tmp2', 'api-token.0123456789ABCDEF.tmp', 'api-token.0123456789abcde.tmp', 'api-token.tmp', 'notes.0123456789abcdef.tmp', 'x-api-token.0123456789abcdef.tmp']) {
  test(`${name} is no token file that is being written`, (t) => {
    const dataDir = tempDir(t)
    writeFileSync(join(dataDir, name), 'x')
    assert.throws(() => checkDataFolder(dataPaths(dataDir)), /holds other files/)
  })
}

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
