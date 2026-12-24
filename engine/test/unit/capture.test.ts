import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { test } from 'node:test'
import type { Capture } from '../../src/capture.ts'
import { captureFolder, giveName, isInside, saveCapture, wholeSlice } from '../../src/capture.ts'
import { onCleanup, tempDir } from '../helpers/cleanup.ts'

test('a slice ends between two device pixels', () => {
  assert.equal(wholeSlice(8_000, 1), 8_000)
  assert.equal(wholeSlice(8_000, 2), 4_000)
  assert.equal(wholeSlice(8_000, 1.5), 5_332)
  // As the browser gives it.
  assert.equal(wholeSlice(8_000, 1.100000023841858), 7_270)
  assert.equal(wholeSlice(1, 3), 1)
})

test('an existing capture folder keeps its permissions and a new one is private', async (t) => {
  const [folder, dataDir] = [tempDir(t), tempDir(t)]
  const before = statSync(folder).mode
  assert.equal(await captureFolder(folder, dataDir), folder)
  assert.equal(statSync(folder).mode, before)
  const made = await captureFolder(join(folder, 'a', 'b'), dataDir)
  assert.equal(statSync(made).mode & 0o777, 0o700)
})

test('a copy that fails or is no longer wanted leaves no file', async (t) => {
  const folder = tempDir(t)
  const file = await open(join(tempDir(t), 'capture'), 'wx+')
  onCleanup(t, () => file.close())
  await file.writeFile(Buffer.alloc(3 * 1024 * 1024, 7))
  const capture: Capture = { format: 'png', file, size: 3 * 1024 * 1024, truncated: false }

  const client = new AbortController()
  const gone = new Error('gone')
  client.abort(gone)
  await assert.rejects(saveCapture(capture, folder, 'p_example', client.signal), gone)
  assert.deepEqual(readdirSync(folder), [])

  const missing = join(folder, 'missing')
  const failing = saveCapture(capture, missing, 'p_example', new AbortController().signal)
  await assert.rejects(failing, (error: Error) => !error.message.includes(folder))
  assert.equal(existsSync(missing), false)

  const saved = await saveCapture(capture, folder, 'p_example', new AbortController().signal)
  assert.equal(statSync(saved).size, capture.size)
})

test('a saved file has its name only once it is complete', async (t) => {
  const folder = tempDir(t)
  const file = await open(join(tempDir(t), 'capture'), 'wx+')
  onCleanup(t, () => file.close())
  await file.writeFile(Buffer.alloc(2 * 1024 * 1024, 7))
  // Holds the copy after its first half.
  const read = file.read.bind(file) as (...args: unknown[]) => Promise<unknown>
  const [half, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
  let reads = 0
  Object.assign(file, {
    read: async (...args: unknown[]) => {
      if (++reads === 2) {
        half.resolve()
        await release.promise
      }
      return read(...args)
    },
  })
  const capture: Capture = { format: 'png', file, size: 2 * 1024 * 1024, truncated: false }
  const saving = saveCapture(capture, folder, 'p_k3v5x2m4q7ab', new AbortController().signal)
  await half.promise
  const [part = '', ...others] = readdirSync(folder)
  assert.match(part, /^\..+_p_k3v5x2m4q7ab_[a-z2-7]{6}\.png\.part$/)
  assert.deepEqual(others, [])
  assert.equal(statSync(join(folder, part)).mode & 0o777, 0o600)
  release.resolve()
  const saved = await saving
  assert.deepEqual(readdirSync(folder), [basename(saved)])
  assert.equal(`.${basename(saved)}.part`, part)
  assert.equal(statSync(saved).mode & 0o777, 0o600)
  assert.equal(statSync(saved).size, capture.size)
})

test('a name that is taken is not overwritten, also on a disk without second names', async (t) => {
  const folder = tempDir(t)
  const [part, path] = [join(folder, '.a.png.part'), join(folder, 'a.png')]
  const noLinks = (): Promise<void> => Promise.reject(Object.assign(new Error('not supported'), { code: 'ENOTSUP' }))
  for (const addName of [undefined, noLinks]) {
    writeFileSync(part, 'new')
    writeFileSync(path, 'old')
    await assert.rejects(giveName(part, path, addName))
    assert.equal(readFileSync(path, 'utf8'), 'old')
    rmSync(path)
    await giveName(part, path, addName)
    assert.equal(readFileSync(path, 'utf8'), 'new')
    assert.deepEqual(readdirSync(folder), ['a.png'])
  }
})

test('a save removes what a killed engine left an hour ago and nothing else', async (t) => {
  const folder = tempDir(t)
  const file = await open(join(tempDir(t), 'capture'), 'wx+')
  onCleanup(t, () => file.close())
  await file.writeFile('x')
  const old = '.2026-12-24T09-30-00Z_p_k3v5x2m4q7ab_x7k2m4.png.part'
  const young = '.2026-12-24T09-30-00Z_p_k3v5x2m4q7ab_x7k2m5.pdf.part'
  const foreign = ['movie.part', '.movie.part', '2026-12-24T09-30-00Z_p_k3v5x2m4q7ab_x7k2m4.png']
  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60_000)
  for (const name of [old, young, ...foreign]) {
    writeFileSync(join(folder, name), '')
    if (name !== young) utimesSync(join(folder, name), twoHoursAgo, twoHoursAgo)
  }
  const capture: Capture = { format: 'pdf', file, size: 1, truncated: false }
  const saved = await saveCapture(capture, folder, 'p_k3v5x2m4q7ab', new AbortController().signal)
  assert.deepEqual(readdirSync(folder).sort(), [young, ...foreign, basename(saved)].sort())
})

test('a folder is inside another one whatever its path looks like', async (t) => {
  const [dataDir, elsewhere] = [tempDir(t), tempDir(t)]
  mkdirSync(join(dataDir, 'profiles'))
  symlinkSync(dataDir, join(elsewhere, 'link'))
  symlinkSync(join(dataDir, 'profiles'), join(elsewhere, 'deep'))
  symlinkSync(elsewhere, join(dataDir, 'out'))
  const inside = [dataDir, join(dataDir, 'new', 'one'), join(elsewhere, 'link'), join(elsewhere, 'link', 'new'), join(elsewhere, 'deep', 'new')]
  for (const path of inside) assert.equal(await isInside(path, dataDir), true, path)
  // The last one leads out of the data folder.
  for (const path of [elsewhere, `${dataDir}-2`, dirname(dataDir), join(dataDir, 'out', 'new')]) {
    assert.equal(await isInside(path, dataDir), false, path)
  }
})
