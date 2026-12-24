import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, linkSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import type { Step } from '../../src/jobs.ts'
import { UploadFile } from '../../src/upload.ts'
import { onCleanup, tempDir } from '../helpers/cleanup.ts'

const step: Step = (work) => work()
const SIZE = 2_500_000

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
  const file = await UploadFile.open(path, dataDir, SIZE)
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
  await assert.rejects(UploadFile.open(second, dataDir, SIZE), { code: 'bad_request', message: /more than one name.*upload the copy/ })
  await assert.rejects(UploadFile.open(pipe, dataDir, SIZE), { code: 'bad_request', message: /not a file/ })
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
