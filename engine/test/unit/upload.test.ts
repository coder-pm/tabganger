import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, linkSync, lstatSync, mkdirSync, readFileSync, renameSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import type { Step } from '../../src/jobs.ts'
import { DEFAULT_LIMITS } from '../../src/limits.ts'
import { holdsFile, UploadFile } from '../../src/upload.ts'
import { onCleanup, tempDir } from '../helpers/cleanup.ts'
import { longestGap } from '../helpers/gap.ts'
import { swapping } from '../helpers/swap.ts'

const step: Step = (work) => work()
const SIZE = 2_500_000
const limits = { ...DEFAULT_LIMITS, uploadBytes: SIZE }

interface Setup {
  file: UploadFile
  folder: string
  dataDir: string
  path: string
  copy: string
}

async function setup(t: TestContext): Promise<Setup> {
  const [folder, dataDir] = [tempDir(t), tempDir(t)]
  const [path, copy] = [join(folder, 'file'), join(folder, 'copy')]
  writeFileSync(path, Buffer.alloc(SIZE, 'a'))
  const file = await UploadFile.open(path, dataDir, limits, step)
  onCleanup(t, () => file.close())
  return { file, folder, dataDir, path, copy }
}

test('the copy has the bytes of the file and only the user can read it', async (t) => {
  const { file, path, copy } = await setup(t)
  assert.equal(await file.copyTo(copy, step), true)
  assert.ok(readFileSync(copy).equals(readFileSync(path)))
  assert.equal(statSync(copy).mode & 0o777, 0o600)
})

test('a file with a second name and a pipe are refused', async (t) => {
  const { folder, dataDir } = await setup(t)
  const [inside, second, pipe] = [join(dataDir, 'inside'), join(folder, 'second'), join(folder, 'pipe')]
  writeFileSync(inside, 'secret')
  linkSync(inside, second)
  execFileSync('mkfifo', [pipe])
  await assert.rejects(UploadFile.open(second, dataDir, limits, step), { code: 'bad_request', message: /more than one name.*upload the copy/ })
  await assert.rejects(UploadFile.open(pipe, dataDir, limits, step), { code: 'bad_request', message: /not a file/ })
})

/** Exact to the nanosecond, which no function of Node.js is. */
const copyTime = (from: string, to: string): unknown => execFileSync('touch', ['-r', from, to])

const changes: Array<[string, (setup: Setup) => void]> = [
  ['another file of the same size and time has its name', ({ folder, path }) => {
    const other = join(folder, 'other')
    writeFileSync(other, Buffer.alloc(SIZE, 'b'))
    copyTime(path, other)
    renameSync(other, path)
  }],
  ['it has other bytes and the same size and time', ({ folder, path }) => {
    const time = join(folder, 'time')
    writeFileSync(time, '')
    copyTime(path, time)
    writeFileSync(path, Buffer.alloc(SIZE, 'b'))
    copyTime(time, path)
  }],
  ['it is longer', ({ path }) => appendFileSync(path, 'b')],
  ['it is gone', ({ path }) => unlinkSync(path)],
  ['it was moved', ({ folder, path }) => renameSync(path, join(folder, 'moved'))],
]
for (const [what, change] of changes) {
  test(`a file is not the same when ${what}`, async (t) => {
    const all = await setup(t)
    assert.equal(await all.file.isSame(), true)
    change(all)
    assert.equal(await all.file.isSame(), false)
  })
}

test('a file that changes while it is copied is not taken', async (t) => {
  const { file, path, copy } = await setup(t)
  let steps = 0
  const slow: Step = (work) => {
    if (++steps === 2) writeFileSync(path, Buffer.alloc(SIZE, 'b'))
    return work()
  }
  assert.equal(await file.copyTo(copy, slow), false)
  assert.ok(steps > 2)
})

test('a file of the data folder is known by the file itself, whatever path has led to it', async (t) => {
  const { folder, dataDir, path } = await setup(t)
  mkdirSync(join(dataDir, 'a/b'), { recursive: true })
  writeFileSync(join(dataDir, 'a/b/inside'), 'secret')
  symlinkSync(join(dataDir, 'a'), join(folder, 'harmless'))
  // A link in the data folder is not the file that it leads to.
  symlinkSync(path, join(dataDir, 'link'))
  const holds = async (path: string): Promise<boolean> => {
    const handle = await open(path)
    try {
      return await holdsFile(dataDir, await handle.stat({ bigint: true }), limits, step)
    } finally {
      await handle.close()
    }
  }
  assert.equal(await holds(join(folder, 'harmless/b/inside')), true)
  assert.equal(await holds(path), false)
  assert.equal(await holdsFile(join(folder, 'nothing'), lstatSync(path, { bigint: true }), limits, step), false)
})

test('a file of a profile that was moved behind a link is one of the data folder', async (t) => {
  const { folder, dataDir } = await setup(t)
  const moved = join(folder, 'moved')
  mkdirSync(join(moved, 'Default'), { recursive: true })
  mkdirSync(join(dataDir, 'profiles'))
  const secret = join(moved, 'Default', 'Cookies')
  writeFileSync(secret, 'secret')
  symlinkSync(moved, join(dataDir, 'profiles', 'p_1'))
  symlinkSync(join(folder, 'gone'), join(dataDir, 'profiles', 'p_2'))
  // Its place tells that already, before the engine looks through the folder.
  for (const path of [secret, join(dataDir, 'profiles', 'p_1', 'Default', 'Cookies')]) {
    await assert.rejects(UploadFile.open(path, dataDir, { ...limits, uploadCheckEntries: 0 }, step), { code: 'bad_request', message: /^(?!.*could not check).*data folder/ })
  }
  assert.equal(await holdsFile(dataDir, statSync(secret, { bigint: true }), limits, step), true)
  // A file that only lies beside the profile can be uploaded.
  const beside = join(folder, 'beside')
  writeFileSync(beside, 'x')
  await (await UploadFile.open(beside, dataDir, limits, step)).close()
})

test('a file is refused when the engine can not look through its data folder', async (t) => {
  const { dataDir, path } = await setup(t)
  for (const name of ['a', 'b', 'c']) writeFileSync(join(dataDir, name), name)
  for (const [entries, ms] of [[2, 20_000], [100, 0]] as const) {
    await assert.rejects(UploadFile.open(path, dataDir, { ...limits, uploadCheckEntries: entries, uploadCheckMs: ms }, step), {
      code: 'bad_request',
      message: /could not check whether the file is in its data folder, so it was not uploaded/,
    })
  }
  // The call can end in the middle.
  let steps = 0
  const ending: Step = (work) => (++steps > 1 ? Promise.reject(new Error('over')) : work())
  mkdirSync(join(dataDir, 'folder'))
  await assert.rejects(UploadFile.open(path, dataDir, limits, ending), /over/)
})

test('a folder that is swapped all the time never gives a file of the data folder', async (t) => {
  const { folder, dataDir } = await setup(t)
  writeFileSync(join(dataDir, 'profiles.json'), 'a real secret')
  const path = swapping(t, folder, dataDir, 'profiles.json')
  let opened = 0
  for (const end = performance.now() + 4_000; performance.now() < end; ) {
    const file = await UploadFile.open(path, dataDir, limits, step).catch(() => null)
    if (!file) continue
    opened++
    assert.equal(file.size, 'harmless'.length)
    await file.close()
  }
  t.diagnostic(`${opened} times the harmless file`)
})

test('the engine goes on with other work while it looks through a large data folder', async (t) => {
  const { dataDir, path } = await setup(t)
  for (let n = 0; n < 100; n++) {
    mkdirSync(join(dataDir, `d${n}`))
    for (let one = 0; one < 500; one++) writeFileSync(join(dataDir, `d${n}`, `${one}`), '')
  }
  const begin = performance.now()
  const gap = await longestGap(async () => (await UploadFile.open(path, dataDir, limits, step)).close())
  t.diagnostic(`50,000 files in ${Math.round(performance.now() - begin)} ms, longest gap ${Math.round(gap)} ms`)
  assert.ok(gap < 200, `${gap} ms`)
})
