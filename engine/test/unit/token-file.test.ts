import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { readOrCreateToken } from '../../src/token-file.ts'
import { onCleanup, tempDir } from '../helpers/cleanup.ts'
import { TOKEN } from '../helpers/environment.ts'

const refused = (error: unknown): boolean => {
  assert.equal((error as { code: string }).code, 'token_file_invalid')
  assert.ok(!(error as Error).message.includes(TOKEN))
  return true
}

test('a missing token file is created in a private folder with a fresh token of 256 bits and mode 0600', (t) => {
  const folder = join(tempDir(t), 'new')
  const file = join(folder, 'token')
  const token = readOrCreateToken(file)
  assert.equal(Buffer.from(token, 'base64url').length, 32)
  assert.notEqual(readOrCreateToken(join(folder, 'other')), token)
  assert.equal(statSync(folder).mode & 0o777, 0o700)
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.equal(readFileSync(file, 'utf8').trim(), token)
  assert.equal(readOrCreateToken(file), token)
})

test('a new token file can be read again whatever the umask is', (t) => {
  const file = join(tempDir(t), 'token')
  const before = process.umask(0o777)
  onCleanup(t, () => void process.umask(before))
  const token = readOrCreateToken(file)
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.equal(readOrCreateToken(file), token)
})

test('a token file with any other mode than 0600 is refused', (t) => {
  const file = join(tempDir(t), 'token')
  writeFileSync(file, TOKEN)
  for (const mode of [0o644, 0o640, 0o620, 0o660, 0o604, 0o700, 0o400]) {
    chmodSync(file, mode)
    assert.throws(() => readOrCreateToken(file), refused, mode.toString(8))
  }
})

test('a token file that can not be read is not taken for a missing one', (t) => {
  const file = join(tempDir(t), 'token')
  writeFileSync(file, TOKEN)
  chmodSync(file, 0)
  assert.throws(() => readOrCreateToken(file), /must be a regular file that you can read/)
})

test('a token file of another user is refused', (t) => {
  const file = join(tempDir(t), 'token')
  writeFileSync(file, TOKEN, { mode: 0o600 })
  assert.equal(readOrCreateToken(file), TOKEN)
  t.mock.method(process as { getuid: () => number }, 'getuid', () => statSync(file).uid + 1)
  assert.throws(() => readOrCreateToken(file), refused)
})

test('a symlink is refused', (t) => {
  const folder = tempDir(t)
  writeFileSync(join(folder, 'real'), TOKEN, { mode: 0o600 })
  symlinkSync(join(folder, 'real'), join(folder, 'token'))
  assert.throws(() => readOrCreateToken(join(folder, 'token')), refused)
})

test('a pipe in the place of the token file is refused at once', (t) => {
  const file = join(tempDir(t), 'token')
  execFileSync('mkfifo', ['-m', '600', file])
  // In a process of its own, because opening a pipe can hold the whole process.
  const module = new URL('../../src/token-file.ts', import.meta.url).href
  const script = `const { readOrCreateToken } = await import(${JSON.stringify(module)})
    try { readOrCreateToken(process.argv[1]) } catch (error) { console.log(error.code) }`
  const output = execFileSync(process.execPath, ['--input-type=module', '--eval', script, file], { encoding: 'utf8', timeout: 20_000, killSignal: 'SIGKILL' })
  assert.equal(output.trim(), 'token_file_invalid')
})

test('a folder and a short token are refused', (t) => {
  const folder = tempDir(t)
  mkdirSync(join(folder, 'token'), { mode: 0o600 })
  assert.throws(() => readOrCreateToken(join(folder, 'token')), refused)
  const short = join(folder, 'short')
  writeFileSync(short, 'x'.repeat(31), { mode: 0o600 })
  assert.throws(() => readOrCreateToken(short), refused)
  writeFileSync(short, 'x'.repeat(32))
  assert.equal(readOrCreateToken(short), 'x'.repeat(32))
})

test('spaces and line ends around a token do not count', (t) => {
  const file = join(tempDir(t), 'token')
  writeFileSync(file, ` ${TOKEN}\r\n`, { mode: 0o600 })
  assert.equal(readOrCreateToken(file), TOKEN)
})

test('reading a token leaves no file open', (t) => {
  const file = join(tempDir(t), 'token')
  readOrCreateToken(file)
  const before = readdirSync('/dev/fd').length
  for (let n = 0; n < 20; n++) readOrCreateToken(file)
  assert.equal(readdirSync('/dev/fd').length, before)
})
