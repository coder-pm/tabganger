import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { readOrCreateToken } from '../../src/token-file.ts'
import { tempDir } from '../helpers/cleanup.ts'
import { TOKEN } from '../helpers/environment.ts'

const refused = (error: unknown): boolean => {
  assert.equal((error as { code: string }).code, 'token_file_invalid')
  assert.ok(!(error as Error).message.includes(TOKEN))
  return true
}

test('a missing token file is created with a fresh token and mode 0600', (t) => {
  const file = join(tempDir(t), 'new', 'token')
  const token = readOrCreateToken(file)
  assert.ok(token.length >= 32)
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.equal(readFileSync(file, 'utf8').trim(), token)
  assert.equal(readOrCreateToken(file), token)
})

test('a token file that others can read is refused', (t) => {
  const file = join(tempDir(t), 'token')
  writeFileSync(file, TOKEN)
  chmodSync(file, 0o644)
  assert.throws(() => readOrCreateToken(file), refused)
})

test('a symlink is refused', (t) => {
  const folder = tempDir(t)
  writeFileSync(join(folder, 'real'), TOKEN, { mode: 0o600 })
  symlinkSync(join(folder, 'real'), join(folder, 'token'))
  assert.throws(() => readOrCreateToken(join(folder, 'token')), refused)
})

test('a folder and a short token are refused', (t) => {
  const folder = tempDir(t)
  mkdirSync(join(folder, 'token'), { mode: 0o600 })
  assert.throws(() => readOrCreateToken(join(folder, 'token')), refused)
  writeFileSync(join(folder, 'short'), 'too-short', { mode: 0o600 })
  assert.throws(() => readOrCreateToken(join(folder, 'short')), refused)
})
