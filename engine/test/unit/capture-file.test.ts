// The file of a capture, in a real folder. Only what a disk can't be made to do is played.
import assert from 'node:assert/strict'
import { chmodSync, closeSync, mkdirSync, openSync, promises, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { visible } from '../../src/cli/visible.ts'
import { saveCapture } from '../../src/client/capture-file.ts'
import { ToolError } from '../../src/client/failures.ts'
import { tempDir } from '../helpers/cleanup.ts'
import { waitFor } from '../helpers/wait.ts'

const TAB = 't_m4q7abk3v5x2'
const BYTES = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0x0a])
const ANOTHER = 'start `tabganger mcp` with another folder after `--capture-dir`'

const never = <T>(): Promise<T> => new Promise(() => {})
const refuse = (code: string) => (): Promise<never> => Promise.reject(Object.assign(new Error('secret-marker'), { code }))
const capture = (folder: string) => ({ folder, tab: TAB, format: 'pdf', bytes: BYTES, visible }) as const

const problem = async (work: Promise<string>): Promise<string> => {
  const error = await work.then(
    (path) => assert.fail(path),
    (error: unknown) => error,
  )
  assert.ok(error instanceof ToolError, String(error))
  return error.message
}

test('the name has the time, the tab, six characters and the format', async (t) => {
  const folder = tempDir(t)
  const before = Math.floor(Date.now() / 1000) * 1000
  const paths = [await saveCapture(capture(folder)), await saveCapture({ ...capture(folder), format: 'png' })]
  for (const [n, format] of ['pdf', 'png'].entries()) {
    const path = paths[n] ?? ''
    const [, day, time] = new RegExp(`^(\\d{4}-\\d\\d-\\d\\d)T(\\d\\d-\\d\\d-\\d\\d)Z_${TAB}_[a-z0-9]{6}\\.${format}$`).exec(path.slice(folder.length + 1)) ?? []
    const at = Date.parse(`${day}T${time?.replaceAll('-', ':')}Z`)
    assert.ok(at >= before && at <= Date.now(), path)
    assert.deepEqual(readFileSync(path), BYTES)
  }
  assert.equal(readdirSync(folder).length, 2)
})

test('a file that is there is not replaced', async (t) => {
  const folder = tempDir(t)
  const given = ['aaaaaa', 'aaaaaa', 'bbbbbb']
  // The second capture can fall into the next second, where the name is free. Then the pair is made again.
  for (let round = 0; ; round++) {
    const inside = join(folder, String(round))
    const left = [...given]
    const characters = (): string => left.shift() ?? assert.fail('too many tries')
    const first = await saveCapture({ ...capture(inside), bytes: Buffer.from('old') }, { characters })
    const second = await saveCapture(capture(inside), { characters })
    if (first.slice(0, -10) !== second.slice(0, -10)) continue
    assert.ok(first.endsWith('_aaaaaa.pdf') && second.endsWith('_bbbbbb.pdf'), second)
    assert.equal(readFileSync(first, 'utf8'), 'old')
    assert.deepEqual(readFileSync(second), BYTES)
    return
  }
})

test('three names that are taken fail and no file is touched', async (t) => {
  const folder = tempDir(t)
  const tried: string[] = []
  const open = (path: string, flags: string, mode: number): ReturnType<typeof promises.open> => {
    tried.push(path)
    writeFileSync(path, 'old')
    return promises.open(path, flags, mode)
  }
  let count = 0
  const text = await problem(saveCapture(capture(folder), { files: { ...promises, open }, characters: () => `aaaaa${count++}` }))
  assert.equal(text, `The names for the file in the folder ${folder} are taken. No file was written. Try again.`)
  assert.equal(new Set(tried).size, 3)
  assert.equal(tried.length, 3)
  for (const path of tried) assert.equal(readFileSync(path, 'utf8'), 'old')
})

test('a missing folder is made and only the user can read it and the file', async (t) => {
  const top = join(tempDir(t), 'a')
  const folder = join(top, 'b')
  const path = await saveCapture(capture(folder))
  assert.deepEqual(readFileSync(path), BYTES)
  if (process.platform !== 'win32') assert.deepEqual([top, folder, path].map((one) => statSync(one).mode & 0o777), [0o700, 0o700, 0o600])
})

test('a path that is a file or leads through one fails with its name', async (t) => {
  const file = join(tempDir(t), 'a')
  writeFileSync(file, 'old')
  for (const folder of [file, join(file, 'b')]) {
    assert.equal(await problem(saveCapture(capture(folder))), `The path ${folder} is not a folder or leads through a file. Tell the user to ${ANOTHER}. No file was written.`)
  }
  assert.equal(readFileSync(file, 'utf8'), 'old')
})

test('a folder without the right to write says what the user has to do', async (t) => {
  const folder = tempDir(t)
  const text = `Tabganger can't write to the folder ${folder}. Tell the user to allow it or to ${ANOTHER}. No file was written.`
  for (const code of ['EACCES', 'EPERM', 'EROFS']) assert.equal(await problem(saveCapture(capture(folder), { files: { ...promises, open: refuse(code) } })), text)
  // The superuser can write everywhere.
  if (process.getuid?.() === 0 || process.platform === 'win32') return
  const locked = join(folder, 'locked')
  mkdirSync(locked)
  chmodSync(locked, 0o500)
  assert.equal(await problem(saveCapture(capture(locked))), text.replace(folder, locked))
})

/** Real files whose bytes do not get through. */
const files = (writeFile: () => Promise<void>) => ({
  ...promises,
  open: async (path: string, flags: string, mode: number) => {
    const file = await promises.open(path, flags, mode)
    return { writeFile, close: () => file.close() }
  },
})

test('a file that was begun is removed when the disk is full', async (t) => {
  const folder = tempDir(t)
  for (const code of ['ENOSPC', 'EDQUOT']) {
    assert.equal(
      await problem(saveCapture(capture(folder), { files: files(refuse(code)) })),
      `There is no space left for the file in the folder ${folder}. Tell the user to make room there. No file was written.`,
    )
  }
  assert.deepEqual(readdirSync(folder), [])
})

test('another error has its code and nothing else of the error', async (t) => {
  const folder = tempDir(t)
  const text = await problem(saveCapture(capture(folder), { files: files(refuse('EIO')) }))
  assert.equal(text, `The file could not be written to the folder ${folder} (EIO). Tell the user to look at the folder or to ${ANOTHER}. No file was written.`)
})

test('a file that can not be removed is named', async (t) => {
  const folder = tempDir(t)
  for (const unlink of [refuse('EIO'), never<void>]) {
    const text = await problem(saveCapture(capture(folder), { files: { ...files(refuse('ENOSPC')), unlink }, characters: () => 'aaaaaa', removeMs: 20 }))
    const [name = ''] = readdirSync(folder)
    assert.ok(text.endsWith(` The unfinished file ${join(folder, name)} may still be there. Tell the user to remove it.`), text)
    await promises.unlink(join(folder, name))
  }
})

/** Each call is over before a timer can run, so a short limit ends only the call that hangs. */
const quick = {
  ...promises,
  mkdir: (path: string, options: { recursive: true; mode: number }) => Promise.resolve(mkdirSync(path, options)),
  open: (path: string, flags: string, mode: number) => {
    closeSync(openSync(path, flags, mode))
    return Promise.resolve({ writeFile: never<void>, close: () => Promise.resolve() })
  },
}

test('a folder that does not answer ends the wait', { timeout: 20_000 }, async (t) => {
  const folder = tempDir(t)
  const silent = `The folder ${folder} did not answer in 0 seconds. Tell the user to look whether its disk is connected.`
  assert.equal(await problem(saveCapture(capture(folder), { files: { ...promises, mkdir: never }, writeMs: 20 })), `${silent} No file was written.`)
  assert.equal(await problem(saveCapture(capture(folder), { files: quick, writeMs: 20 })), `${silent} No file was written.`)
  assert.deepEqual(readdirSync(folder), [])
  const opening = await problem(saveCapture(capture(folder), { files: { ...quick, open: never }, writeMs: 20, characters: () => 'aaaaaa' }))
  assert.ok(opening.startsWith(`${silent} The unfinished file ${folder}`) && opening.endsWith('_aaaaaa.pdf may still be there. Tell the user to remove it.'), opening)
})

test('a folder that answers after the end of the wait gets no file', { timeout: 20_000 }, async (t) => {
  const folder = tempDir(t)
  let goOn = (): void => {}
  const held = new Promise<void>((resolve) => (goOn = resolve))
  const done: string[] = []
  // An error thrown in here would reach nobody, because the capture has failed already.
  const wrong: string[] = []
  const late = {
    mkdir: async () => {
      await held
      done.push('mkdir')
    },
    open: () => {
      wrong.push('opened')
      return never<never>()
    },
    unlink: promises.unlink,
  }
  await problem(saveCapture(capture(folder), { files: late, writeMs: 20 }))
  const opensLate = {
    ...quick,
    open: async (path: string, flags: string, mode: number) => {
      await held
      const file = await promises.open(path, flags, mode)
      return { writeFile: () => Promise.resolve(void wrong.push('written')), close: () => file.close().finally(() => done.push('close')) }
    },
    unlink: (path: string) => promises.unlink(path).finally(() => done.push('unlink')),
  }
  await problem(saveCapture(capture(folder), { files: opensLate, writeMs: 20 }))
  goOn()
  await waitFor('the late calls', () => done.length === 3)
  assert.deepEqual([wrong, readdirSync(folder)], [[], []])
})
