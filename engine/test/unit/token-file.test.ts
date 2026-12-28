import assert from 'node:assert/strict'
import { execFile, execFileSync, spawnSync } from 'node:child_process'
import fs, { chmodSync, existsSync, lutimesSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { createToken, heldToken, randomToken, readOrCreateToken, replaceToken, TEMPORARY } from '../../src/token-file.ts'
import { onCleanup, tempDir } from '../helpers/cleanup.ts'
import { TOKEN } from '../helpers/environment.ts'

/** For a process of its own. Prints the token, or the code of the error. */
const SCRIPT = `const { readOrCreateToken } = await import(${JSON.stringify(new URL('../../src/token-file.ts', import.meta.url).href)})
  try { console.log(readOrCreateToken(process.argv[1])) } catch (error) { console.log(error.code) }`
const LIMITS = { encoding: 'utf8', timeout: 20_000, killSignal: 'SIGKILL' } as const

const UNFINISHED = 'token.0123456789abcdef.tmp'

/** Sets the time of the last change two minutes back. */
function age(path: string): void {
  const then = new Date(Date.now() - 120_000)
  utimesSync(path, then, then)
}

/** A folder with a valid token file. */
function withToken(t: TestContext): { folder: string; file: string } {
  const folder = tempDir(t)
  const file = join(folder, 'token')
  writeFileSync(file, TOKEN, { mode: 0o600 })
  return { folder, file }
}

/** Lets a function of the file system fail until it is given back. */
function failing(t: TestContext, name: 'linkSync' | 'renameSync' | 'writeFileSync', code: string): () => void {
  const mocked = t.mock.method(fs, name, () => {
    throw Object.assign(new Error(code), { code })
  })
  syncBuiltinESMExports()
  const restore = (): void => {
    mocked.mock.restore()
    syncBuiltinESMExports()
  }
  onCleanup(t, restore)
  return restore
}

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
  const output = execFileSync(process.execPath, ['--input-type=module', '--eval', SCRIPT, file], LIMITS)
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

test('a token file that another start has made in the meantime is read and stays as it is', (t) => {
  const folder = tempDir(t)
  const file = join(folder, 'token')
  writeFileSync(file, `${TOKEN}\n`, { mode: 0o600 })
  assert.equal(createToken(file), TOKEN)
  assert.equal(readFileSync(file, 'utf8'), `${TOKEN}\n`)
  assert.deepEqual(readdirSync(folder), ['token'])
  // It has to pass the same checks as any other.
  chmodSync(file, 0o644)
  assert.throws(() => createToken(file), /its permissions must be 0600/)
})

test('a new token file is alone in its folder', (t) => {
  const folder = tempDir(t)
  readOrCreateToken(join(folder, 'token'))
  assert.deepEqual(readdirSync(folder), ['token'])
})

test('a start removes an unfinished token file that is older than a minute', (t) => {
  const { folder, file } = withToken(t)
  writeFileSync(join(folder, UNFINISHED), 'x')
  age(join(folder, UNFINISHED))
  assert.equal(readOrCreateToken(file), TOKEN)
  assert.deepEqual(readdirSync(folder), ['token'])
})

test('a start leaves an unfinished token file that is younger than a minute', (t) => {
  const { folder, file } = withToken(t)
  writeFileSync(join(folder, UNFINISHED), 'x')
  assert.equal(readOrCreateToken(file), TOKEN)
  assert.deepEqual(readdirSync(folder).sort(), ['token', UNFINISHED])
})

test('a start removes only regular files with the name of an unfinished token file', (t) => {
  // Each in a folder of its own, because a failed removal ends the search for more.
  const linked = withToken(t)
  const target = join(tempDir(t), 'target')
  writeFileSync(target, 'precious')
  symlinkSync(target, join(linked.folder, UNFINISHED))
  // The link and its target are both old, so the kind of the file decides alone.
  const then = new Date(Date.now() - 120_000)
  lutimesSync(join(linked.folder, UNFINISHED), then, then)
  age(target)
  const nested = withToken(t)
  mkdirSync(join(nested.folder, UNFINISHED))
  age(join(nested.folder, UNFINISHED))
  for (const { folder, file } of [linked, nested]) {
    assert.equal(readOrCreateToken(file), TOKEN)
    assert.deepEqual(readdirSync(folder).sort(), ['token', UNFINISHED])
  }
  assert.equal(readFileSync(target, 'utf8'), 'precious')
})

test('a start leaves old files whose names only look like the one of an unfinished token file', (t) => {
  const { folder, file } = withToken(t)
  const names = ['token.tmp', `${UNFINISHED}.bak`, 'other.0123456789abcdef.tmp']
  for (const name of names) {
    writeFileSync(join(folder, name), 'x')
    age(join(folder, name))
  }
  assert.equal(readOrCreateToken(file), TOKEN)
  assert.deepEqual(readdirSync(folder).sort(), ['token', ...names].sort())
})

test('reading the token file that another start has made removes nothing', (t) => {
  const { folder, file } = withToken(t)
  writeFileSync(join(folder, UNFINISHED), 'x')
  age(join(folder, UNFINISHED))
  assert.equal(createToken(file), TOKEN)
  assert.deepEqual(readdirSync(folder).sort(), ['token', UNFINISHED])
})

test('the file that is written first has the name that the check of the data folder lets pass', (t) => {
  const file = join(tempDir(t), 'token')
  const link = fs.linkSync
  const written: string[] = []
  const linking = t.mock.method(fs, 'linkSync', (...args: Parameters<typeof link>) => {
    written.push(String(args[0]))
    link(...args)
  })
  syncBuiltinESMExports()
  onCleanup(t, () => {
    linking.mock.restore()
    syncBuiltinESMExports()
  })
  readOrCreateToken(file)
  assert.equal(written.length, 1)
  assert.ok(written[0]?.startsWith(file) && TEMPORARY.test(written[0].slice(file.length)), written[0])
})

test('a disk that takes no byte leaves no token file, and the next start makes one', (t) => {
  const folder = tempDir(t)
  const file = join(folder, 'token')
  // Files of this process can't grow. Without the trap the signal for that would end it.
  const limited = `trap '' XFSZ; ulimit -f 0 || exit 99; exec "$0" --input-type=module --eval "$1" "$2"`
  const { error, status, stdout } = spawnSync('bash', ['-c', limited, process.execPath, SCRIPT, file], LIMITS)
  if (error && 'code' in error && error.code === 'ENOENT') return t.skip('this computer has no bash')
  if (status === 99) return t.skip('bash has no limit for the size of files here')
  assert.equal(stdout, 'token_file_invalid\n')
  assert.deepEqual(readdirSync(folder), [])
  assert.equal(readOrCreateToken(file), readFileSync(file, 'utf8').trim())
})

test('a file system without hard links gets a token file too, and none when the write fails', (t) => {
  const folder = tempDir(t)
  const file = join(folder, 'token')
  failing(t, 'linkSync', 'EPERM')
  // Only the write into the file itself fails, not the one beside it.
  const write = fs.writeFileSync
  let writes = 0
  const second = t.mock.method(fs, 'writeFileSync', (...args: Parameters<typeof write>) => {
    if (++writes === 2) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' })
    write(...args)
  })
  syncBuiltinESMExports()
  assert.throws(() => readOrCreateToken(file), /does not exist and could not be created/)
  assert.equal(writes, 2)
  assert.deepEqual(readdirSync(folder), [])
  second.mock.restore()
  syncBuiltinESMExports()

  const token = readOrCreateToken(file)
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.equal(readFileSync(file, 'utf8'), `${token}\n`)
  assert.equal(createToken(file), token)
  assert.deepEqual(readdirSync(folder), ['token'])
})

test('two processes that start at once get the same token', async (t) => {
  const folder = tempDir(t)
  for (let n = 0; n < 20; n++) {
    const file = join(folder, String(n), 'token')
    const start = (): Promise<{ stdout: string }> => promisify(execFile)(process.execPath, ['--input-type=module', '--eval', SCRIPT, file], LIMITS)
    const [one, two] = await Promise.all([start(), start()])
    assert.ok(existsSync(file))
    const token = readFileSync(file, 'utf8')
    assert.deepEqual([one.stdout, two.stdout], [token, token], `round ${n}`)
  }
})

test('a token is replaced by a whole new file with mode 0600', (t) => {
  const { folder, file } = withToken(t)
  const token = randomToken()
  assert.equal(Buffer.from(token, 'base64url').length, 32)
  const rename = fs.renameSync
  const written: string[] = []
  const renaming = t.mock.method(fs, 'renameSync', (...args: Parameters<typeof rename>) => {
    written.push(String(args[0]))
    assert.deepEqual([readFileSync(args[0], 'utf8'), readFileSync(file, 'utf8')], [`${token}\n`, TOKEN])
    rename(...args)
  })
  syncBuiltinESMExports()
  onCleanup(t, () => {
    renaming.mock.restore()
    syncBuiltinESMExports()
  })
  replaceToken(file, token)
  // Only a file with this name is removed by a later start when a crash leaves it.
  assert.ok(written[0]?.startsWith(file) && TEMPORARY.test(written[0].slice(file.length)), written[0])
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.equal(readOrCreateToken(file), token)
  assert.deepEqual(readdirSync(folder), ['token'])
})

test('a replacement that fails leaves the old token and no other file', (t) => {
  for (const name of ['renameSync', 'writeFileSync'] as const) {
    const { folder, file } = withToken(t)
    const restore = failing(t, name, 'EIO')
    assert.throws(() => replaceToken(file, randomToken()), { code: 'EIO' })
    restore()
    assert.equal(readFileSync(file, 'utf8'), TOKEN)
    assert.deepEqual(readdirSync(folder), ['token'])
  }
})

test('a look at the token makes no file and follows no link', (t) => {
  const { folder, file } = withToken(t)
  assert.equal(heldToken(file), TOKEN)
  assert.equal(heldToken(join(folder, 'missing')), null)
  symlinkSync(file, join(folder, 'link'))
  assert.equal(heldToken(join(folder, 'link')), null)
  assert.equal(heldToken(folder), null)
  assert.deepEqual(readdirSync(folder).sort(), ['link', 'token'])
})
