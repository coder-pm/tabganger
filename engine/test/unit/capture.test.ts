import assert from 'node:assert/strict'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Capture } from '../../src/capture.ts'
import { captureFolder, saveCapture, wholeSlice } from '../../src/capture.ts'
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
  const folder = tempDir(t)
  const before = statSync(folder).mode
  assert.equal(await captureFolder(folder), folder)
  assert.equal(statSync(folder).mode, before)
  const made = await captureFolder(join(folder, 'a', 'b'))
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
