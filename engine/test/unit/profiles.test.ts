import assert from 'node:assert/strict'
import fs, { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import type { DataPaths } from '../../src/paths.ts'
import { dataPaths, outsideCacheFolder } from '../../src/paths.ts'
import { ProfileStore } from '../../src/profiles.ts'
import { onCleanup, setEnvironment, tempDir } from '../helpers/cleanup.ts'
import { captureLog } from '../helpers/log.ts'

const GONE = 'p_aaaaaaaaaaaa'
const OTHER = 'p_bbbbbbbbbbbb'

function paths(t: TestContext): DataPaths {
  return dataPaths(tempDir(t))
}

function onDisk(p: DataPaths): { profiles: Array<Record<string, unknown>>; deleting: string[] } {
  return JSON.parse(readFileSync(p.profilesFile, 'utf8')) as ReturnType<typeof onDisk>
}

const code = (expected: string) => (error: unknown) => (error as { code: string }).code === expected

test('created profiles survive a new load', async (t) => {
  const p = paths(t)
  const store = await ProfileStore.load(p)
  const work = store.create(' work ')
  store.create('lab-a')

  assert.match(work.id, /^p_[a-z2-7]{12}$/)
  assert.equal(work.askBeforeSubmit, true)
  assert.equal(work.headless, false)
  assert.equal(work.keychain, 'mock')
  assert.equal(work.browser, 'own')
  assert.deepEqual((await ProfileStore.load(p)).all(), store.all())
  assert.deepEqual(store.all().map((profile) => profile.name), ['work', 'lab-a'])
  assert.equal(statSync(p.profilesFile).mode & 0o777, 0o600)
})

test('rename and update change one profile and keep its id', async (t) => {
  const p = paths(t)
  const store = await ProfileStore.load(p)
  const { id } = store.create('work')
  store.rename(id, 'lab-a')
  store.setAskBeforeSubmit(id, false)
  store.setHeadless(id, true)
  const loaded = (await ProfileStore.load(p)).get(id)
  assert.equal(loaded.name, 'lab-a')
  assert.equal(loaded.askBeforeSubmit, false)
  assert.equal(loaded.headless, true)
})

test('a profile without the setting for the window has one and the setting is kept', async (t) => {
  for (const [stored, headless] of [[undefined, false], [false, false], [true, true]] as const) {
    const p = paths(t)
    writeFileSync(p.profilesFile, JSON.stringify({ version: 1, profiles: [{ ...valid, headless: stored }], deleting: [] }))
    assert.deepEqual((await ProfileStore.load(p)).all(), [{ ...valid, headless, browser: 'own' }])
  }
})

test('a profile without a kind of browser runs in the own one and a stored kind is kept', async (t) => {
  for (const [stored, browser] of [[undefined, 'own'], ['own', 'own'], ['chrome', 'chrome']] as const) {
    const p = paths(t)
    writeFileSync(p.profilesFile, JSON.stringify({ version: 1, profiles: [{ ...valid, browser: stored }], deleting: [] }))
    assert.deepEqual((await ProfileStore.load(p)).all(), [{ ...valid, headless: false, browser }])
  }
})

test('a profile made for Google Chrome is stored with its kind and without the keychain of the system', async (t) => {
  const p = paths(t)
  const store = await ProfileStore.load(p)
  const profile = store.create('work', 'chrome')
  assert.deepEqual([profile.browser, profile.keychain], ['chrome', 'mock'])
  assert.deepEqual(onDisk(p).profiles, [{ ...profile }])
  // No setting changes the kind.
  store.rename(profile.id, 'lab-a')
  store.setAskBeforeSubmit(profile.id, false)
  store.setHeadless(profile.id, true)
  assert.deepEqual((await ProfileStore.load(p)).all(), [{ ...profile, name: 'lab-a', askBeforeSubmit: false, headless: true }])
})

test('a profile that uses the keychain of the system keeps it', async (t) => {
  const p = paths(t)
  writeFileSync(p.profilesFile, JSON.stringify({ version: 1, profiles: [{ ...valid, keychain: 'system' }], deleting: [] }))
  assert.equal((await ProfileStore.load(p)).get(GONE).keychain, 'system')
})

test('a name can be used once, whatever its case or form', async (t) => {
  const store = await ProfileStore.load(paths(t))
  const cafe = store.create('Caf\u00e9')
  const work = store.create('work')
  assert.throws(() => store.create('CAFE\u0301'), code('name_taken'))
  assert.throws(() => store.rename(work.id, 'caf\u00e9'), code('name_taken'))
  assert.throws(() => store.create('wo\u200brk'), code('name_invalid'))
  // The small form of this capital is two characters that make up one.
  store.create('\u1e97')
  assert.throws(() => store.create('T\u0308'), code('name_taken'))
  // Its own name in another case is free.
  assert.equal(store.rename(cafe.id, 'CAF\u00c9').name, 'CAF\u00c9')
})

test('an id wins over a name', async (t) => {
  const store = await ProfileStore.load(paths(t))
  const other = store.create('lab-a')
  const work = store.create('work')
  assert.throws(() => store.rename(other.id, work.id), code('name_invalid'))
  // The rules for names keep this out. The lookup must not depend on them.
  other.name = work.id
  assert.equal(store.find(work.id), work)
})

test('delete removes the folder and the profile', async (t) => {
  const p = paths(t)
  const store = await ProfileStore.load(p)
  const { id } = store.create('work')
  const folder = store.ensureFolder(id)
  assert.equal(statSync(folder).mode & 0o777, 0o700)
  writeFileSync(join(folder, 'Cookies'), 'x')
  store.startDelete(id)
  assert.deepEqual(onDisk(p), { version: 1, profiles: [], deleting: [id] })
  await store.finishDelete(id)
  assert.deepEqual(onDisk(p), { version: 1, profiles: [], deleting: [] })
  assert.deepEqual(readdirSync(p.profilesDir), [])
  assert.throws(() => store.get(id), code('profile_not_found'))
})

test('a delete that was interrupted is finished at the next load', async (t) => {
  const p = paths(t)
  mkdirSync(join(p.profilesDir, GONE), { recursive: true })
  writeFileSync(p.profilesFile, JSON.stringify({ version: 1, profiles: [], deleting: [GONE] }))
  await ProfileStore.load(p)
  assert.equal(existsSync(join(p.profilesDir, GONE)), false)
  assert.deepEqual(onDisk(p).deleting, [])
})

test('a delete that still fails does not end the start and its folder does not count as one of no profile', async (t) => {
  const p = paths(t)
  const locked = join(p.profilesDir, GONE, 'locked')
  mkdirSync(locked, { recursive: true })
  writeFileSync(join(locked, 'Cookies'), 'x')
  chmodSync(locked, 0o500)
  onCleanup(t, () => chmodSync(locked, 0o700))
  writeFileSync(p.profilesFile, JSON.stringify({ version: 1, profiles: [], deleting: [GONE] }))
  const written = captureLog(t)
  await ProfileStore.load(p)
  assert.match(written(), /interrupted delete still fails profileId=p_a{12}/)
  assert.doesNotMatch(written(), /belong to no profile/)
  assert.deepEqual(onDisk(p).deleting, [GONE])
})

test('a delete and a new profile keep the notes of the other deletes', async (t) => {
  const p = paths(t)
  const store = await ProfileStore.load(p)
  const [first, second] = [store.create('work').id, store.create('lab-a').id]
  store.startDelete(first)
  store.startDelete(second)
  store.create('lab-b')
  assert.deepEqual(onDisk(p).deleting, [first, second])
  await store.finishDelete(first)
  assert.deepEqual(onDisk(p).deleting, [second])
})

test('a delete removes what the browser keeps outside of the profile folder', async (t) => {
  const home = tempDir(t)
  setEnvironment(t, { HOME: home, XDG_CONFIG_HOME: '', XDG_CACHE_HOME: '' })
  const data = process.platform === 'darwin' ? join(home, 'Library', 'Application Support') : join(home, '.config')
  const p = dataPaths(join(data, 'Tabganger'))
  mkdirSync(p.dataDir, { recursive: true })
  const store = await ProfileStore.load(p)
  const { id } = store.create('work')
  const cache = outsideCacheFolder(store.ensureFolder(id)) ?? ''
  assert.ok(cache.startsWith(home))
  mkdirSync(cache, { recursive: true })
  store.startDelete(id)
  await store.finishDelete(id)
  assert.equal(existsSync(cache), false)
})

test('a folder that belongs to no profile is left alone and counted in the log', async (t) => {
  const p = paths(t)
  mkdirSync(join(p.profilesDir, GONE), { recursive: true })
  const written = captureLog(t)
  await ProfileStore.load(p)
  assert.equal(existsSync(join(p.profilesDir, GONE)), true)
  assert.match(written(), /belong to no profile were left alone count=1\n/)
})

test('a delete can only reach folders directly inside profiles/', async (t) => {
  const p = paths(t)
  const store = await ProfileStore.load(p)
  const outside = join(p.dataDir, 'outside')
  mkdirSync(outside)
  for (const id of ['../outside', outside, '', '.', `${GONE}/../../outside`]) {
    await assert.rejects(store.finishDelete(id), id)
  }
  assert.equal(existsSync(outside), true)
  assert.equal(existsSync(p.profilesDir), true)
})

const valid = { id: GONE, name: 'work', createdAt: '2026-12-23T21:00:00.000Z', askBeforeSubmit: true, keychain: 'mock' }
const corrupt: Array<[string, string]> = [
  ['half a file', '{"version":1,"profi'],
  ['an empty file', ''],
  ['another version', JSON.stringify({ version: 2, profiles: [], deleting: [] })],
  ['no list of deletes', JSON.stringify({ version: 1, profiles: [] })],
  ['an id that is a path', JSON.stringify({ version: 1, profiles: [], deleting: ['../..'] })],
  ['a profile without a keychain mode', JSON.stringify({ version: 1, profiles: [{ ...valid, keychain: undefined }], deleting: [] })],
  ['a keychain mode that does not exist', JSON.stringify({ version: 1, profiles: [{ ...valid, keychain: 'x' }], deleting: [] })],
  ['a profile whose id is a path', JSON.stringify({ version: 1, profiles: [{ ...valid, id: '../x' }], deleting: [] })],
  ['a profile that does not say whether to ask before a submit', JSON.stringify({ version: 1, profiles: [{ ...valid, askBeforeSubmit: undefined }], deleting: [] })],
  ['a setting for the window that is a text', JSON.stringify({ version: 1, profiles: [{ ...valid, headless: 'yes' }], deleting: [] })],
  ['a setting for the window that is null', JSON.stringify({ version: 1, profiles: [{ ...valid, headless: null }], deleting: [] })],
  ['a kind of browser that does not exist', JSON.stringify({ version: 1, profiles: [{ ...valid, browser: 'x' }], deleting: [] })],
  ['a kind of browser that is null', JSON.stringify({ version: 1, profiles: [{ ...valid, browser: null }], deleting: [] })],
  ['a profile for Google Chrome that uses the keychain of the system', JSON.stringify({ version: 1, profiles: [{ ...valid, browser: 'chrome', keychain: 'system' }], deleting: [] })],
  ['a name with a line break', JSON.stringify({ version: 1, profiles: [{ ...valid, name: 'wo\nrk' }], deleting: [] })],
  ['a name with a space at its end', JSON.stringify({ version: 1, profiles: [{ ...valid, name: 'work ' }], deleting: [] })],
  ['a date that is none', JSON.stringify({ version: 1, profiles: [{ ...valid, createdAt: 'nonsense 1' }], deleting: [] })],
  [
    'a profile named with the id of another',
    JSON.stringify({ version: 1, profiles: [valid, { ...valid, id: OTHER, name: GONE }], deleting: [] }),
  ],
  ['the same id twice', JSON.stringify({ version: 1, profiles: [valid, { ...valid, name: 'lab-a' }], deleting: [] })],
  ['the same name twice', JSON.stringify({ version: 1, profiles: [valid, { ...valid, id: OTHER, name: 'WORK' }], deleting: [] })],
  ['a profile that is being deleted too', JSON.stringify({ version: 1, profiles: [valid], deleting: [GONE] })],
]
for (const [what, content] of corrupt) {
  test(`a profile list with ${what} is refused and left untouched`, async (t) => {
    const p = paths(t)
    writeFileSync(p.profilesFile, content)
    await assert.rejects(ProfileStore.load(p), (error: Error) => {
      assert.ok(code('profiles_corrupt')(error))
      assert.ok(error.message.includes(p.profilesFile))
      return true
    })
    assert.equal(readFileSync(p.profilesFile, 'utf8'), content)
  })
}

for (const [what, one, other] of [
  ['two names count as one', 'work', 'WORK'],
  ['two names differ only in the case of a letter with a mark', '\u1e97', 'T\u0308'],
] as const) {
  test(`a profile list in which ${what} is refused with both names and ids`, async (t) => {
    const p = paths(t)
    const content = JSON.stringify({ version: 1, profiles: [{ ...valid, name: one }, { ...valid, id: OTHER, name: other }], deleting: [] })
    writeFileSync(p.profilesFile, content)
    await assert.rejects(ProfileStore.load(p), (error: Error) => {
      assert.ok(code('profiles_corrupt')(error))
      for (const part of [`"${one}" (${valid.id})`, `"${other}" (${OTHER})`, p.profilesFile]) assert.ok(error.message.includes(part), error.message)
      return true
    })
    assert.equal(readFileSync(p.profilesFile, 'utf8'), content)
  })
}

test('a failed write leaves the old list on disk and in memory', async (t) => {
  const p = paths(t)
  const store = await ProfileStore.load(p)
  store.create('work')
  const before = readFileSync(p.profilesFile, 'utf8')
  chmodSync(p.dataDir, 0o500)
  onCleanup(t, () => chmodSync(p.dataDir, 0o700))
  assert.throws(() => store.create('lab-a'))
  assert.equal(readFileSync(p.profilesFile, 'utf8'), before)
  assert.equal(store.all().length, 1)
})

test('a new list is synced before it takes the place of the old one and its folder after that', async (t) => {
  const p = paths(t)
  const store = await ProfileStore.load(p)
  const synced: string[] = []
  const fsync = t.mock.method(fs, 'fsyncSync', (fd: number) => {
    synced.push(`${fs.fstatSync(fd).isDirectory() ? 'folder' : 'file'}, list ${existsSync(p.profilesFile) ? 'there' : 'missing'}`)
  })
  syncBuiltinESMExports()
  onCleanup(t, () => {
    fsync.mock.restore()
    syncBuiltinESMExports()
  })
  store.create('work')
  assert.deepEqual(synced, ['file, list missing', 'folder, list there'])
})

test('a profile list that can not be read is refused and left untouched', async (t) => {
  const p = paths(t)
  const content = JSON.stringify({ version: 1, profiles: [valid], deleting: [] })
  writeFileSync(p.profilesFile, content)
  chmodSync(p.profilesFile, 0o000)
  await assert.rejects(ProfileStore.load(p), code('profiles_corrupt'))
  chmodSync(p.profilesFile, 0o600)
  assert.equal(readFileSync(p.profilesFile, 'utf8'), content)
})

test('a list is never written through a link', async (t) => {
  const p = paths(t)
  const store = await ProfileStore.load(p)
  const target = join(p.dataDir, 'target')
  writeFileSync(target, 'precious')
  symlinkSync(target, p.profilesTempFile)
  store.create('work')
  assert.equal(readFileSync(target, 'utf8'), 'precious')
  assert.equal(onDisk(p).profiles.length, 1)
})

test('the folder in which the browser keeps caches outside a profile is known', (t) => {
  const mac = [join(homedir(), 'Library', 'Application Support'), join(homedir(), 'Library', 'Caches')] as const
  for (const [config, cacheHome, linux] of [
    ['/x/config', '/x/cache', ['/x/config', '/x/cache']],
    // An empty variable counts as none.
    ['', '', [join(homedir(), '.config'), join(homedir(), '.cache')]],
  ] as const) {
    const [data, cache] = process.platform === 'darwin' ? mac : linux
    setEnvironment(t, { XDG_CONFIG_HOME: config, XDG_CACHE_HOME: cacheHome })
    // The name of a folder can begin with two dots.
    for (const name of ['Tabganger', '..x']) assert.equal(outsideCacheFolder(join(data, name, 'profiles', GONE)), join(cache, name, 'profiles', GONE))
    for (const folder of [`/tmp/profiles/${GONE}`, data, `${data}-2/${GONE}`]) assert.equal(outsideCacheFolder(folder), null)
  }
})
