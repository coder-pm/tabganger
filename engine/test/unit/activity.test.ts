import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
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
