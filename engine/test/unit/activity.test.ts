import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import type { ActivityEntry } from '../../src/activity.ts'
import { ActivityLog } from '../../src/activity.ts'
import { DEFAULT_LIMITS } from '../../src/limits.ts'
import type { DataPaths } from '../../src/paths.ts'
import { dataPaths } from '../../src/paths.ts'
import { tempDir } from '../helpers/cleanup.ts'
import { FakeDriver } from '../helpers/fake-driver.ts'
import { TestEngine } from '../helpers/in-process.ts'
import { captureLog } from '../helpers/log.ts'
import { waitFor } from '../helpers/wait.ts'

const ENTRY: ActivityEntry = {
  profileId: 'p_k3v5x2m4q7ab',
  profile: 'work',
  action: 'navigate',
  url: 'https://example.com/?q=…',
  tabId: 't_example',
  outcome: 'ok',
}

function setup(t: TestContext, maxBytes: number = DEFAULT_LIMITS.activityMaxBytes): { paths: DataPaths; activity: ActivityLog } {
  const paths = dataPaths(tempDir(t))
  return { paths, activity: new ActivityLog(paths, maxBytes) }
}

const linesOf = (file: string): Array<Record<string, unknown>> =>
  readFileSync(file, 'utf8')
    .split('\n')
    .slice(0, -1)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
const modeOf = (file: string): number => statSync(file).mode & 0o777

test('a line has the time, the fields that are known and nothing else', async (t) => {
  const { paths, activity } = setup(t)
  const before = Date.now()
  activity.add(ENTRY)
  activity.add({ profileId: ENTRY.profileId, profile: 'two\nlines "quoted"', action: 'tab.close', url: undefined, outcome: 'internal', reason: 'idle' })
  await activity.stop()
  const lines = linesOf(paths.activityFile)
  const [first, second] = lines
  assert.equal(lines.length, 2)
  assert.deepEqual(Object.keys(first ?? {}), ['time', 'profileId', 'profile', 'action', 'url', 'tabId', 'outcome'])
  assert.deepEqual(first, { time: first?.time, ...ENTRY })
  assert.equal(new Date(String(first?.time)).toISOString(), first?.time)
  assert.ok(Date.parse(String(first?.time)) >= before)
  assert.deepEqual(second, { time: second?.time, profileId: ENTRY.profileId, profile: 'two\nlines "quoted"', action: 'tab.close', outcome: 'internal', reason: 'idle' })
  assert.equal(modeOf(paths.activityFile), 0o600)
})

test('a file over the limit becomes the old one and both are private', async (t) => {
  const { paths, activity } = setup(t, 1_000)
  writeFileSync(paths.activityFile, `${'x'.repeat(999)}\n`, { mode: 0o600 })
  writeFileSync(paths.oldActivityFile, 'old', { mode: 0o600 })
  // Exactly at the limit it still takes a line.
  activity.add({ ...ENTRY, tabId: 't_1' })
  activity.add({ ...ENTRY, tabId: 't_2' })
  activity.add({ ...ENTRY, tabId: 't_3' })
  await activity.stop()
  assert.match(readFileSync(paths.oldActivityFile, 'utf8'), /^x{999}\n[^\n]*"t_1"[^\n]*\n$/)
  assert.deepEqual(linesOf(paths.activityFile).map(({ tabId }) => tabId), ['t_2', 't_3'])
  assert.deepEqual([modeOf(paths.activityFile), modeOf(paths.oldActivityFile)], [0o600, 0o600])
})

test('200 quick writes keep their order', async (t) => {
  const { paths, activity } = setup(t)
  for (let n = 0; n < 200; n++) activity.add({ ...ENTRY, tabId: `t_${n}` })
  await activity.stop()
  assert.deepEqual(linesOf(paths.activityFile).map(({ tabId }) => tabId), Array.from({ length: 200 }, (_, n) => `t_${n}`))
})

test('a write that fails is reported once until one works again', async (t) => {
  const log = captureLog(t)
  const { paths, activity } = setup(t)
  const warnings = (): number => log().split('the activity log can not be written').length - 1
  mkdirSync(paths.activityFile)
  for (let n = 0; n < 5; n++) activity.add(ENTRY)
  await waitFor('the warning', () => warnings() > 0)
  await sleep(50)
  assert.equal(warnings(), 1)
  assert.match(log(), /code=EISDIR/)
  assert.ok(!log().includes(paths.dataDir), log())
  rmdirSync(paths.activityFile)
  activity.add(ENTRY)
  await waitFor('the file', () => existsSync(paths.activityFile) && linesOf(paths.activityFile).length === 1)
  rmSync(paths.activityFile)
  mkdirSync(paths.activityFile)
  for (let n = 0; n < 5; n++) activity.add(ENTRY)
  await activity.stop()
  // One that works in between makes the next failure worth a line again.
  assert.equal(warnings(), 2)
})

test('nothing is written after the end', async (t) => {
  const { paths, activity } = setup(t)
  await activity.stop()
  activity.add(ENTRY)
  await activity.stop()
  assert.equal(existsSync(paths.activityFile), false)
})

test('the engine corrects the mode of the files at its start and does not touch a folder', async (t) => {
  const dataDir = tempDir(t)
  const { activityFile, oldActivityFile, profilesFile } = dataPaths(dataDir)
  writeFileSync(profilesFile, '{"version":1,"profiles":[],"deleting":[]}')
  for (const file of [activityFile, oldActivityFile]) {
    writeFileSync(file, '')
    chmodSync(file, 0o644)
  }
  const engine = await new TestEngine(t, new FakeDriver(), dataDir).start()
  assert.deepEqual([modeOf(activityFile), modeOf(oldActivityFile)], [0o600, 0o600])
  await engine.engine.stop()

  const other = tempDir(t)
  mkdirSync(join(other, 'activity.log'), { mode: 0o755 })
  writeFileSync(dataPaths(other).profilesFile, '{"version":1,"profiles":[],"deleting":[]}')
  const log = captureLog(t)
  const second = await new TestEngine(t, new FakeDriver(), other).start()
  assert.equal(modeOf(join(other, 'activity.log')), 0o755)
  // A log that can't be written does not end a command.
  await second.fails({ type: 'profile.open', profileId: 'p_aaaaaaaaaaaa' }, 'profile_not_found')
  const profileId = await second.create('work')
  await second.ok({ type: 'profile.open', profileId })
  await second.engine.stop()
  assert.match(log(), /the activity log can not be written/)
})

const HALF = '{"time":"half'

test('a half line gets its end before the next line and at the start', async (t) => {
  const { paths, activity } = setup(t)
  writeFileSync(paths.activityFile, HALF, { mode: 0o600 })
  activity.add({ ...ENTRY, tabId: 't_1' })
  await activity.stop()
  appendFileSync(paths.activityFile, HALF)
  const second = new ActivityLog(paths, 1_000_000)
  second.start()
  await second.stop()
  const [first, line, third, end] = readFileSync(paths.activityFile, 'utf8').split('\n')
  assert.deepEqual([first, third, end], [HALF, HALF, ''])
  assert.equal((JSON.parse(line ?? '') as ActivityEntry).tabId, 't_1')
  // Nothing to end and nothing to begin.
  const size = statSync(paths.activityFile).size
  const again = new ActivityLog(paths, 1)
  again.start()
  await again.stop()
  assert.equal(statSync(paths.activityFile).size, size)
  const other = setup(t)
  other.activity.start()
  await other.activity.stop()
  assert.equal(existsSync(other.paths.activityFile), false)
})

test('a log that can not be put aside goes on in its file', async (t) => {
  const log = captureLog(t)
  const { paths, activity } = setup(t, 1_000)
  mkdirSync(paths.oldActivityFile)
  for (let n = 0; n < 50; n++) activity.add({ ...ENTRY, tabId: `t_${n}` })
  await activity.stop()
  assert.equal(linesOf(paths.activityFile).length, 50)
  assert.equal(log().split(' warn ').length - 1, 1, log())
  assert.match(log(), /goes on in the same file/)
})

test('a pipe in the place of the log is refused and holds nothing up', async (t) => {
  const log = captureLog(t)
  const dataDir = tempDir(t)
  const { activityFile, profilesFile } = dataPaths(dataDir)
  writeFileSync(profilesFile, '{"version":1,"profiles":[],"deleting":[]}')
  execFileSync('mkfifo', [activityFile])
  const engine = await new TestEngine(t, new FakeDriver(), dataDir).start()
  assert.match(log(), /the activity log can not be written, because something that is not a file has its name/)
  await engine.ok({ type: 'profile.open', profileId: await engine.create('work') })
  const started = Date.now()
  assert.equal(await engine.engine.stop(), true)
  assert.ok(Date.now() - started < 1_000)
  assert.equal(log().split('the activity log').length - 1, 1, log())

  // One that comes later fails like every other log that can't be written.
  const { paths, activity } = setup(t)
  execFileSync('mkfifo', [paths.activityFile])
  activity.add(ENTRY)
  await activity.stop()
  assert.match(log(), /the activity log can not be written error=Error/)
})

/** Holds every write until the function that comes back is called. */
async function holdWrites(t: TestContext): Promise<() => void> {
  const file = await open(join(tempDir(t), 'any'), 'w')
  const prototype = Object.getPrototypeOf(file) as FileHandle
  await file.close()
  // eslint-disable-next-line @typescript-eslint/unbound-method
  const { appendFile } = prototype
  const { promise, resolve } = Promise.withResolvers<void>()
  t.mock.method(prototype, 'appendFile', async function (this: FileHandle, text: string) {
    await promise
    await appendFile.call(this, text)
  })
  return resolve
}

test('a disk that hangs holds up neither the end nor the memory', async (t) => {
  const log = captureLog(t)
  const { paths, activity } = setup(t)
  const release = await holdWrites(t)
  for (let n = 0; n < 10_100; n++) activity.add({ ...ENTRY, tabId: `t_${n}` })
  const started = Date.now()
  await activity.stop()
  assert.ok(Date.now() - started < 3_000)
  assert.equal(log().split('new lines are left out').length - 1, 1)
  assert.match(log(), /were not written in time/)
  release()
  await waitFor('the lines', () => linesOf(paths.activityFile).length === 10_000)
  assert.equal(linesOf(paths.activityFile).at(-1)?.tabId, 't_9999')
})
