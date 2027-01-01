import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { chmodSync, existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import { setImmediate, setTimeout as sleep } from 'node:timers/promises'
import { LaunchError } from '../../src/browser/driver.ts'
import type { EngineConfig } from '../../src/engine.ts'
import { DataLock } from '../../src/lock.ts'
import { dataPaths } from '../../src/paths.ts'
import type { BrowserKind } from '../../src/profiles.ts'
import { ProfileStore } from '../../src/profiles.ts'
import type { ProfileView } from '../../src/protocol.ts'
import { replaceToken } from '../../src/token-file.ts'
import { Agent } from '../helpers/api.ts'
import { onCleanup, tempDir } from '../helpers/cleanup.ts'
import { TOKEN } from '../helpers/environment.ts'
import { FakeDriver, fakePage } from '../helpers/fake-driver.ts'
import { TestEngine } from '../helpers/in-process.ts'
import { captureLog } from '../helpers/log.ts'
import { pickPort } from '../helpers/ports.ts'
import { waitFor } from '../helpers/wait.ts'

interface Setup {
  engine: TestEngine
  driver: FakeDriver
  dataDir: string
}

async function setup(t: TestContext, driver = new FakeDriver(), config: Partial<EngineConfig> = {}): Promise<Setup> {
  const dataDir = tempDir(t)
  return { engine: await new TestEngine(t, driver, dataDir, config).start(), driver, dataDir }
}

async function createKind(engine: TestEngine, browser: BrowserKind): Promise<string> {
  const { profile } = await engine.ok({ type: 'profiles.create', name: browser, browser })
  return (profile as ProfileView).id
}

/** A gate that holds a fake launch until the test opens it. */
function gate(): { passed: () => Promise<void>; open: () => void } {
  let open = (): void => {}
  const waiting = new Promise<void>((resolve) => (open = resolve))
  return { passed: () => waiting, open }
}

/** Holds the removal of profile folders until the test lets it go on. */
function holdRemovals(t: TestContext): () => void {
  const { passed, open } = gate()
  // eslint-disable-next-line @typescript-eslint/unbound-method
  const original = ProfileStore.prototype.finishDelete
  t.mock.method(ProfileStore.prototype, 'finishDelete', async function (this: ProfileStore, id: string) {
    await passed()
    await original.call(this, id)
  })
  return open
}

async function assertLockFree(dataDir: string, expected: boolean): Promise<void> {
  const { lockFile } = dataPaths(dataDir)
  const lock = await DataLock.acquire(lockFile, join(dataDir, 'other.pid'), 0)
  lock?.release()
  assert.equal(lock !== null, expected)
}

test('the first state shows an empty engine and the version from package.json', async (t) => {
  const { engine, dataDir } = await setup(t)
  const { port } = engine.state.api
  assert.ok(port > 0)
  assert.deepEqual(engine.state, {
    type: 'state',
    engine: { version: '0.1.0', protocol: 1 },
    browser: { status: 'ready', progress: null, error: null },
    api: { listening: true, port, error: null },
    profiles: [],
    attention: [],
    approvals: [],
  })
  assert.equal(statSync(dataDir).mode & 0o777, 0o700)
})

test('opening and closing a profile walks through every status', async (t) => {
  const { engine, driver, dataDir } = await setup(t)
  const id = await engine.create('work')
  await engine.ok({ type: 'profile.open', profileId: id })
  assert.equal(engine.profile(id)?.pid, 4242)
  assert.equal(driver.sessions[0]?.shown, 1)
  assert.equal(driver.launches[0]?.userDataDir, join(dataDir, 'profiles', id))
  await engine.ok({ type: 'profile.close', profileId: id })
  assert.equal(engine.profile(id)?.pid, null)
  const seen = engine.states.map((state) => state.profiles[0]?.status).filter(Boolean)
  assert.deepEqual(seen, ['stopped', 'starting', 'running', 'closing', 'stopped'])
})

test('rename and update reply with the profile, show it in the state and keep it on disk', async (t) => {
  const { engine, dataDir } = await setup(t)
  const profileId = await engine.create('work')

  const renamed = (await engine.ok({ type: 'profiles.rename', profileId, name: 'lab-a' })).profile as ProfileView
  assert.equal(renamed.name, 'lab-a')
  assert.deepEqual(engine.messages.at(-2), { ...engine.state, profiles: [renamed] })

  const command = { type: 'profiles.update', profileId, askBeforeSubmit: false } as const
  const updated = (await engine.ok(command)).profile as ProfileView
  assert.deepEqual(updated, { ...renamed, askBeforeSubmit: false })
  assert.deepEqual(engine.messages.at(-2), { ...engine.state, profiles: [updated] })

  await engine.engine.stop()
  const next = await new TestEngine(t, new FakeDriver(), dataDir).start()
  assert.deepEqual(next.state.profiles, [updated])
})

interface SilentTabs {
  engine: TestEngine
  profileId: string
  tabIds: string[]
  pass: (ms: number) => Promise<void>
  said: string[]
  change: (...values: boolean[]) => void
  popUp: () => void
  /** Opens a tab of the same kind in a profile and resolves to its id. */
  open: (profileId: string) => Promise<string>
  /** How many listeners have come so far. */
  listeners: () => number
  /** Has the browser take the listener with this number now. */
  answer: (listener: number) => void
}

/**
 * A profile that does not ask, with two open tabs whose browser does not answer about the listener for forms by itself.
 * The timers of the engine go on only when the test moves them. The listeners are counted from 0 in the order in which
 * they came. `answers` names those that the browser takes at once. It takes another one when the test calls `answer`.
 */
async function silentTabs(t: TestContext, answers: number[] = []): Promise<SilentTabs> {
  const taken: Array<PromiseWithResolvers<unknown>> = []
  const answer = (listener: number): void => {
    const one = taken[listener]
    assert.ok(one)
    one.resolve({ identifier: 'one' })
  }
  const newCDPSession = (): Promise<unknown> => {
    const one = Promise.withResolvers<unknown>()
    const listener = taken.push(one) - 1
    if (answers.includes(listener)) answer(listener)
    const send = (): Promise<unknown> => one.promise
    return Promise.resolve(Object.assign(new EventEmitter(), { send, detach: () => Promise.resolve() }))
  }
  const newPage = (): ReturnType<typeof fakePage> => fakePage({ context: () => ({ newCDPSession }) } as unknown as Parameters<typeof fakePage>[0])
  const driver = new FakeDriver()
  driver.onLaunch = (browser) => {
    browser.newTab = () => Promise.resolve(newPage())
  }
  const { engine } = await setup(t, driver)
  const profileId = await engine.create('work')
  await engine.ok({ type: 'profiles.update', profileId, askBeforeSubmit: false })
  captureLog(t)
  const { timers } = t.mock
  timers.enable({ apis: ['setTimeout'] })
  // The engine imports the timers by their names. Only this call gives it the played ones.
  syncBuiltinESMExports()
  // The engine stops with the real ones.
  onCleanup(t, () => {
    timers.reset()
    syncBuiltinESMExports()
  })
  const pass = async (ms: number): Promise<void> => {
    await setImmediate()
    timers.tick(ms)
    await setImmediate()
  }
  // On the played clock too, so that a tab that closes in the test ends its own timer.
  const visit = { url: 'http://127.0.0.1/', allowLogin: false, timeoutMs: 20_000, challengeMs: 0 }
  const open = async (inProfile: string): Promise<string> => {
    let isOver = false
    const opening = engine.engine.tabs.open(inProfile, visit, new AbortController().signal).finally(() => (isOver = true))
    while (!isOver) await pass(10)
    return (await opening).id
  }
  const tabIds = [await open(profileId), await open(profileId)]
  /** Each change adds what its answer says to the list when the answer comes. */
  const said: string[] = []
  const change = (...values: boolean[]): void => {
    for (const askBeforeSubmit of values) {
      void engine.ok({ type: 'profiles.update', profileId, askBeforeSubmit }).then(({ profile }) => said.push((profile as ProfileView).askBeforeSubmit ? 'asks' : 'does not ask'))
    }
  }
  const popUp = (): void => {
    const [session] = driver.sessions
    assert.ok(session)
    engine.engine.tabs.adopt(profileId, { session, page: newPage() }, null)
  }
  return { engine, profileId, tabIds, pass, said, change, popUp, open, listeners: () => taken.length, answer }
}

test('a change of the setting is answered after one limit when two tabs do not answer, and the state comes with the answer', async (t) => {
  const { engine, profileId, pass } = await silentTabs(t)
  const before = engine.messages.length
  const types = (): string[] => engine.messages.slice(before).map(({ type }) => type)
  const changing = engine.ok({ type: 'profiles.update', profileId, askBeforeSubmit: true })
  await pass(0)
  assert.deepEqual(types(), [])
  await pass(2_000)
  assert.deepEqual(types(), ['state', 'reply'])
  assert.equal(((await changing).profile as ProfileView).askBeforeSubmit, true)
})

test('a command that comes while a change of the setting waits for the tabs is not undone by it', async (t) => {
  const { engine, profileId, pass } = await silentTabs(t)
  const changing = engine.ok({ type: 'profiles.update', profileId, askBeforeSubmit: true, headless: true })
  await pass(0)
  assert.equal(((await engine.ok({ type: 'profiles.update', profileId, headless: false })).profile as ProfileView).headless, false)
  const answered = engine.messages.length
  await pass(2_000)
  assert.equal(engine.messages.length, answered + 2)
  assert.equal(((await changing).profile as ProfileView).headless, false)
  assert.equal(engine.profile(profileId)?.headless, false)
})

for (const { what, asksBefore = false, first, later = [], expected } of [
  { what: 'on', first: [true], expected: ['asks'] },
  { what: 'on, off and on in one turn', first: [true, false, true], expected: ['asks', 'asks', 'asks'] },
  { what: 'on, then off and on in one turn', first: [true], later: [false, true], expected: ['asks', 'asks', 'asks'] },
  { what: 'off and on in one turn when it was on', asksBefore: true, first: [false, true], expected: ['asks', 'asks'] },
]) {
  test(`no answer says that the profile asks before the limit of the last listener is over: ${what}`, async (t) => {
    const { pass, said, change } = await silentTabs(t)
    if (asksBefore) {
      change(true)
      await pass(2_000)
      assert.deepEqual(said.splice(0), ['asks'])
    }
    change(...first)
    await pass(500)
    if (later.length > 0) {
      change(...later)
      await pass(0)
    }
    assert.deepEqual(said, [])
    // The limit counts from the last change.
    const left = later.length > 0 ? 2_000 : 1_500
    await pass(left - 1)
    assert.deepEqual(said, [])
    await pass(1)
    assert.deepEqual(said, expected)
  })
}

for (const [what, first, later] of [
  ['in one turn', [true, false], []],
  ['one after the other', [true], [false]],
] as const) {
  test(`on and off are both answered at once: ${what}`, async (t) => {
    const { pass, said, change } = await silentTabs(t)
    change(...first)
    await pass(0)
    change(...later)
    await pass(0)
    assert.deepEqual(said, ['does not ask', 'does not ask'])
  })
}

test('a tab that closes during a change of the setting does not hold the answer', async (t) => {
  const { engine, tabIds, pass, said, change } = await silentTabs(t)
  const [one, two] = tabIds
  assert.ok(one !== undefined && two !== undefined)
  change(true)
  await pass(500)
  await engine.engine.tabs.close(one)
  await pass(0)
  assert.deepEqual(said, [])
  await engine.engine.tabs.close(two)
  await pass(0)
  assert.deepEqual(said, ['asks'])
})

test('a change of the setting waits for the next listener of a tab that had taken the one before', async (t) => {
  // The first listener of the first tab.
  const { engine, tabIds, pass, said, change } = await silentTabs(t, [0])
  const [, silent] = tabIds
  assert.ok(silent !== undefined)
  change(true)
  await pass(500)
  change(false, true)
  await pass(500)
  // From here on only the first tab holds the answers.
  await engine.engine.tabs.close(silent)
  await pass(1_499)
  assert.deepEqual(said, [])
  await pass(1)
  assert.deepEqual(said, ['asks', 'asks', 'asks'])
})

test('a change of the setting waits for the listener of a tab that a page opens during the wait, until the limit of the whole wait', async (t) => {
  const { pass, said, change, popUp, listeners } = await silentTabs(t)
  change(true)
  await pass(500)
  assert.equal(listeners(), 2)
  popUp()
  await pass(1_499)
  assert.deepEqual(said, [])
  await pass(1)
  // The limit of the two other tabs is over.
  assert.deepEqual(said, ['asks'])
  assert.equal(listeners(), 3)
})

test('a change of the setting is answered when a tab that a page opened during the wait has its listener', async (t) => {
  const { pass, said, change, popUp, answer } = await silentTabs(t)
  change(true)
  await pass(500)
  popUp()
  await pass(500)
  answer(0)
  answer(1)
  await pass(499)
  assert.deepEqual(said, [])
  await pass(1)
  answer(2)
  await pass(0)
  assert.deepEqual(said, ['asks'])
})

test('a tab that a page opens just before the limit does not get a limit of its own', async (t) => {
  const { pass, said, change, popUp, answer } = await silentTabs(t)
  change(true)
  await pass(1_000)
  // The first two tabs do not hold the answer any more when the limit is over.
  popUp()
  answer(0)
  answer(1)
  await pass(999)
  popUp()
  answer(2)
  await pass(0)
  assert.deepEqual(said, [])
  await pass(1)
  assert.deepEqual(said, ['asks'])
})

test('a change of the setting does not wait for the tabs of another profile', async (t) => {
  const { engine, pass, said, change } = await silentTabs(t)
  const other = await engine.create('lab-a')
  await engine.ok({ type: 'profiles.update', profileId: other, askBeforeSubmit: false })
  change(true)
  await pass(500)
  let isAnswered = false
  void engine.ok({ type: 'profiles.update', profileId: other, askBeforeSubmit: true }).then(() => (isAnswered = true))
  await pass(0)
  assert.deepEqual([isAnswered, said], [true, []])
  await pass(1_500)
  assert.deepEqual(said, ['asks'])
})

test('a change of the setting that comes again after the limit waits one limit for the tabs once more', async (t) => {
  const { pass, said, change } = await silentTabs(t)
  change(true)
  await pass(2_000)
  assert.deepEqual(said, ['asks'])
  change(true)
  await pass(1_999)
  assert.deepEqual(said, ['asks'])
  await pass(1)
  assert.deepEqual(said, ['asks', 'asks'])
})

test('a page that opens a tab during each limit does not hold the answer to a change of the setting', async (t) => {
  const { pass, said, change, popUp } = await silentTabs(t)
  let passed = 0
  let answeredAt: number | null = null
  change(true)
  await pass(0)
  for (let n = 0; n < 6; n++) {
    popUp()
    for (const ms of [1_999, 1]) {
      await pass(ms)
      passed += ms
      if (said.length > 0) answeredAt ??= passed
    }
  }
  assert.deepEqual([said, answeredAt], [['asks'], 2_000])
})

test('each answer waits for the last listener of a tab when the setting goes off and on twice during the wait', async (t) => {
  const { pass, said, change } = await silentTabs(t)
  change(true)
  await pass(500)
  change(false, true)
  await pass(500)
  change(false, true)
  await pass(1_999)
  assert.deepEqual(said, [])
  await pass(1)
  assert.deepEqual(said, ['asks', 'asks', 'asks', 'asks', 'asks'])
})

test('a tab that does not answer costs a change of the setting one limit beside tabs that do', async (t) => {
  // All but the listener of the second tab.
  const { pass, said, change, popUp } = await silentTabs(t, [0, 2, 3])
  change(true)
  await pass(500)
  popUp()
  await pass(500)
  popUp()
  await pass(999)
  assert.deepEqual(said, [])
  await pass(1)
  assert.deepEqual(said, ['asks'])
})

test('a change of the setting that comes again waits for the listener of a tab that came since the answer', async (t) => {
  const { pass, said, change, popUp, answer } = await silentTabs(t, [0, 1])
  change(true)
  await pass(0)
  assert.deepEqual(said, ['asks'])
  await pass(1_900)
  popUp()
  await pass(50)
  change(true)
  await pass(249)
  assert.deepEqual(said, ['asks'])
  answer(2)
  await pass(0)
  assert.deepEqual(said, ['asks', 'asks'])
})

test('a change of the setting that comes again before the limit of the one before is over gets a whole limit', async (t) => {
  const { pass, said, change, popUp } = await silentTabs(t, [0, 1])
  change(true)
  await pass(0)
  assert.deepEqual(said, ['asks'])
  await pass(1_900)
  popUp()
  await pass(50)
  change(true)
  await pass(1_999)
  assert.deepEqual(said, ['asks'])
  await pass(1)
  assert.deepEqual(said, ['asks', 'asks'])
})

test('an older limit does not end the wait of a later change', async (t) => {
  const { pass, said, change, popUp, listeners, answer } = await silentTabs(t)
  change(true)
  await pass(800)
  assert.equal(listeners(), 2)
  change(false, true)
  await pass(1_500)
  assert.equal(listeners(), 4)
  popUp()
  await pass(100)
  // Those of the last change. The tab that the page opened holds the answers from here on.
  answer(2)
  answer(3)
  await pass(399)
  assert.deepEqual(said, [])
  await pass(1)
  assert.deepEqual(said, ['asks', 'asks', 'asks'])
})

test('a command that still waits is answered with the last change of its profile', async (t) => {
  const { pass, said, change } = await silentTabs(t)
  change(true)
  await pass(1_500)
  change(true)
  await pass(1_500)
  change(true)
  await pass(1_999)
  assert.deepEqual(said, [])
  await pass(1)
  assert.deepEqual(said, ['asks', 'asks', 'asks'])
})

test('a change of the setting in one profile does not move the limit of another', async (t) => {
  const { engine, pass, said, change, open } = await silentTabs(t)
  const other = await engine.create('lab-a')
  await engine.ok({ type: 'profiles.update', profileId: other, askBeforeSubmit: false })
  await open(other)
  change(true)
  await pass(1_500)
  let isAnswered = false
  void engine.ok({ type: 'profiles.update', profileId: other, askBeforeSubmit: true }).then(() => (isAnswered = true))
  await pass(499)
  assert.deepEqual([said, isAnswered], [[], false])
  await pass(1)
  assert.deepEqual([said, isAnswered], [['asks'], false])
  await pass(1_499)
  assert.equal(isAnswered, false)
  await pass(1)
  assert.equal(isAnswered, true)
})

test('changes of the setting of one profile are answered in the order in which they came', async (t) => {
  const { engine, profileId, pass } = await silentTabs(t)
  const order: number[] = []
  const change = (inProfile: string, askBeforeSubmit: boolean, n: number): Promise<unknown> =>
    engine.ok({ type: 'profiles.update', profileId: inProfile, askBeforeSubmit }).then(() => order.push(n))
  const withoutTabs = await engine.create('lab-a')
  for (const values of [[true, false], [false, true], [true, false, true], [true, true]]) {
    await Promise.all(values.map((value, n) => change(withoutTabs, value, n)))
    assert.deepEqual(order.splice(0), [...values.keys()])
  }
  void change(profileId, true, 0)
  await pass(1_500)
  void change(profileId, true, 1)
  await pass(1_999)
  assert.deepEqual(order, [])
  await pass(1)
  assert.deepEqual(order, [0, 1])
})

test('two opens at once start one browser', async (t) => {
  const { engine, driver } = await setup(t)
  const profileId = await engine.create('work')
  await Promise.all([
    engine.ok({ type: 'profile.open', profileId }),
    engine.ok({ type: 'profile.open', profileId }),
  ])
  assert.equal(driver.launches.length, 1)
  assert.equal(driver.sessions[0]?.shown, 2)
})

test('a browser that ended by itself is started again', async (t) => {
  const { engine, driver } = await setup(t)
  const profileId = await engine.create('work')
  await engine.ok({ type: 'profile.open', profileId })
  driver.sessions[0]?.end()
  assert.equal(engine.profile(profileId)?.status, 'stopped')
  await engine.ok({ type: 'profile.open', profileId })
  assert.equal(driver.launches.length, 2)
})

test('a delete during a launch waits for it, closes the browser and removes the folder', async (t) => {
  const { engine, driver, dataDir } = await setup(t)
  const { passed, open } = gate()
  driver.beforeLaunch = passed
  const profileId = await engine.create('work')
  const folder = join(dataDir, 'profiles', profileId)

  const opening = engine.fails({ type: 'profile.open', profileId }, 'profile_not_found')
  await sleep(0)
  const deleting = engine.ok({ type: 'profiles.delete', profileId })
  await sleep(0)
  assert.equal(engine.profile(profileId)?.status, 'deleting')
  await engine.fails({ type: 'profile.open', profileId }, 'profile_not_found')
  await engine.fails({ type: 'profiles.rename', profileId, name: 'lab-a' }, 'profile_not_found')
  assert.equal(existsSync(folder), true)

  open()
  await Promise.all([opening, deleting])
  assert.equal(driver.sessions[0]?.closes, 1)
  assert.equal(existsSync(folder), false)
  assert.deepEqual(engine.state.profiles, [])
})

test('a folder that can not be removed is reported and removed at the next start', async (t) => {
  const { engine, dataDir } = await setup(t)
  const profileId = await engine.create('work')
  const locked = join(dataDir, 'profiles', profileId, 'locked')
  mkdirSync(locked, { recursive: true })
  writeFileSync(join(locked, 'Cookies'), 'x')
  chmodSync(locked, 0o500)
  onCleanup(t, () => {
    if (existsSync(locked)) chmodSync(locked, 0o700)
  })
  const message = await engine.fails({ type: 'profiles.delete', profileId }, 'delete_incomplete')
  assert.ok(message.includes(join(dataDir, 'profiles', profileId)))
  assert.deepEqual(engine.state.profiles, [])
  await engine.engine.stop()

  chmodSync(locked, 0o700)
  await new TestEngine(t, new FakeDriver(), dataDir).start()
  assert.equal(existsSync(join(dataDir, 'profiles', profileId)), false)
})

test('a failed launch is reported without the reason of the browser library', async (t) => {
  const { engine, driver } = await setup(t)
  const profileId = await engine.create('work')
  driver.beforeLaunch = () => Promise.reject(new LaunchError('sandbox'))
  await engine.fails({ type: 'profile.open', profileId }, 'browser_launch_failed')
  assert.equal(engine.profile(profileId)?.status, 'stopped')
})

test('a computer without a screen is named in the answer and in the log', async (t) => {
  const { engine, driver } = await setup(t)
  const profileId = await engine.create('work')
  const log = captureLog(t)
  driver.beforeLaunch = () => Promise.reject(new LaunchError('no_display'))
  assert.equal(
    await engine.fails({ type: 'profile.open', profileId }, 'browser_launch_failed'),
    'The browser could not be started, because this computer has no screen for a window. Set the profile to run without a window, or start Tabganger under a virtual display.',
  )
  assert.match(log(), /the browser did not start.* reason=no_display/)
})

for (const [reason, text] of [
  ['chrome_missing', 'This profile runs in Google Chrome, which is not installed on this computer. Install Google Chrome, or use a profile that runs in the browser of Tabganger.'],
  ['chrome_no_answer', 'Google Chrome started and did not answer Tabganger in time. Try once more: a first start on a slow computer can take that long. If it happens again, a policy of a company or of an administrator can be the cause. Tabganger does not get around it. Use a profile that runs in the browser of Tabganger then.'],
] as const) {
  test(`a start of Google Chrome that fails says what to do: ${reason}`, async (t) => {
    const { engine, driver } = await setup(t)
    const profileId = await createKind(engine, 'chrome')
    const log = captureLog(t)
    driver.beforeLaunch = () => Promise.reject(new LaunchError(reason))
    assert.equal(await engine.fails({ type: 'profile.open', profileId }, 'browser_launch_failed'), text)
    assert.match(log(), new RegExp(`the browser did not start.* reason=${reason}`))
    // Nothing is started in its place.
    assert.deepEqual(driver.launches.map(({ browser }) => browser), ['chrome'])
  })
}

/** A profile without a window in which an agent has opened a tab. The browser closes only when the test ends it. */
async function windowless(t: TestContext): Promise<Setup & { profileId: string; openTab: () => Promise<unknown> }> {
  const driver = new FakeDriver()
  driver.onLaunch = (session) => {
    session.newTab = () => Promise.resolve(fakePage())
  }
  const { engine, dataDir } = await setup(t, driver)
  const profileId = await engine.create('work')
  await engine.ok({ type: 'profiles.update', profileId, headless: true })
  const visit = { url: 'http://127.0.0.1/', allowLogin: false, timeoutMs: 20_000, challengeMs: 0 }
  const openTab = (): Promise<unknown> => engine.engine.tabs.open(profileId, visit, new AbortController().signal)
  await openTab()
  const [session] = driver.sessions
  assert.ok(session)
  session.stuck = true
  return { engine, driver, dataDir, profileId, openTab }
}

test('no call of an agent starts the browser while it gets its window', async (t) => {
  const { engine, driver, profileId, openTab } = await windowless(t)
  await openTab()
  const opening = engine.ok({ type: 'profile.open', profileId })
  await waitFor('the end of the browser', () => engine.profile(profileId)?.status === 'closing')
  const late = openTab()
  driver.sessions[0]?.end()
  assert.deepEqual(await opening, { closedTabs: 2 })
  await late
  assert.deepEqual(driver.launches.map(({ headless }) => headless), [true, false])
  assert.deepEqual(driver.sessions.map(({ shown, opened }) => [shown, opened]), [[0, 2], [1, 1]])
})

test('stop while a profile gets its window starts no browser', async (t) => {
  const { engine, driver, profileId } = await windowless(t)
  const opening = engine.fails({ type: 'profile.open', profileId }, 'shutting_down')
  await waitFor('the end of the browser', () => engine.profile(profileId)?.status === 'closing')
  const stopping = engine.engine.stop()
  await sleep(20)
  driver.sessions[0]?.end()
  await opening
  assert.equal(await stopping, true)
  assert.equal(driver.launches.length, 1)
})

test('the message of an unknown launch error is in neither the reply nor the log', async (t) => {
  const { engine, driver } = await setup(t)
  const profileId = await engine.create('work')
  let log = ''
  t.mock.method(process.stderr, 'write', (text: string) => {
    log += text
    return true
  })
  driver.beforeLaunch = () => Promise.reject(new Error('page https://example.com/?key=secret-marker'))
  await engine.fails({ type: 'profile.open', profileId }, 'browser_launch_failed')
  assert.match(log, /the browser did not start/)
  assert.ok(!log.includes('secret-marker'))
  assert.ok(!JSON.stringify(engine.messages).includes('secret-marker'))
})

test('a browser that ended right after its launch is not shown as running', async (t) => {
  const { engine, driver } = await setup(t)
  const profileId = await engine.create('work')
  driver.onLaunch = (session) => session.end()
  await engine.fails({ type: 'profile.open', profileId }, 'browser_launch_failed')
  assert.equal(engine.profile(profileId)?.status, 'stopped')
  assert.ok(!engine.states.some((state) => state.profiles[0]?.status === 'running'))
})

const ENDED = 'the browser of a profile ended and the engine had not closed it'

test('a browser that ends by itself leaves one line in the log', async (t) => {
  const { engine, driver } = await setup(t)
  const profileId = await engine.create('work')
  await engine.ok({ type: 'profile.open', profileId })
  const log = captureLog(t)
  driver.sessions[0]?.end()
  assert.equal(engine.profile(profileId)?.status, 'stopped')
  const lines = log().split('\n').filter((line) => line.includes(ENDED))
  assert.equal(lines.length, 1, log())
  assert.ok(lines[0]?.endsWith(` info ${ENDED} profileId=${profileId} pid=4242`), lines[0])
})

for (const [how, end] of [
  ['the user closes the profile', ({ engine }, profileId) => engine.ok({ type: 'profile.close', profileId })],
  ['the profile is deleted', ({ engine }, profileId) => engine.ok({ type: 'profiles.delete', profileId })],
  ['the engine stops', ({ engine }) => engine.engine.stop()],
  ['the session closes it', ({ driver }) => driver.sessions[0]?.close()],
] as Array<[string, (setup: Setup, profileId: string) => Promise<unknown> | undefined]>) {
  test(`the log does not call it an end from outside when ${how}`, async (t) => {
    const all = await setup(t)
    const profileId = await all.engine.create('work')
    await all.engine.ok({ type: 'profile.open', profileId })
    const log = captureLog(t)
    await end(all, profileId)
    assert.equal(all.driver.sessions[0]?.closes, 1)
    assert.ok(!log().includes(ENDED), log())
  })
}

test('the log says so when the browser of a profile ends while its delete waits', async (t) => {
  const { engine, driver } = await setup(t)
  const profileId = await engine.create('work')
  await engine.ok({ type: 'profile.open', profileId })
  const [session] = driver.sessions
  assert.ok(session)
  // A second open holds the queue of the profile.
  const { passed, open } = gate()
  session.show = passed
  const opening = engine.ok({ type: 'profile.open', profileId })
  await sleep(0)
  const deleting = engine.ok({ type: 'profiles.delete', profileId })
  await sleep(0)
  assert.equal(engine.profile(profileId)?.status, 'deleting')
  const log = captureLog(t)
  session.end()
  open()
  await Promise.all([opening, deleting])
  assert.equal(session.closes, 0)
  assert.equal(log().split(ENDED).length - 1, 1, log())
})

test('a profile can not be opened before the browser is downloaded', async (t) => {
  const driver = new FakeDriver()
  driver.installed = false
  const { engine } = await setup(t, driver)
  const profileId = await engine.create('work')
  await engine.fails({ type: 'profile.open', profileId }, 'browser_missing')
  assert.equal(driver.launches.length, 0)
})

test('a profile in Google Chrome starts while the own browser is missing, downloads or failed to download', async (t) => {
  const driver = new FakeDriver()
  driver.installed = false
  const { passed, open } = gate()
  driver.onInstall = async () => {
    await passed()
    throw new Error('no network')
  }
  const { engine } = await setup(t, driver)
  const [own, chrome] = [await createKind(engine, 'own'), await createKind(engine, 'chrome')]
  const openBoth = async (status: string): Promise<void> => {
    assert.equal(engine.state.browser.status, status)
    const before = driver.launches.length
    await engine.ok({ type: 'profile.open', profileId: chrome })
    await engine.ok({ type: 'profile.close', profileId: chrome })
    await engine.fails({ type: 'profile.open', profileId: own }, 'browser_missing')
    assert.deepEqual(driver.launches.slice(before).map(({ browser }) => browser), ['chrome'])
  }
  await openBoth('missing')
  await engine.ok({ type: 'browser.install' })
  await openBoth('installing')
  // A start of Chrome that fails says nothing about the own browser, whose download goes on.
  driver.beforeLaunch = () => Promise.reject(new LaunchError('unknown'))
  await engine.fails({ type: 'profile.open', profileId: chrome }, 'browser_launch_failed')
  assert.equal(engine.state.browser.status, 'installing')
  driver.beforeLaunch = () => Promise.resolve()
  open()
  await waitFor('the download to fail', () => engine.state.browser.status !== 'installing')
  await openBoth('failed')
})

test('a second install joins the first and the state follows the progress', async (t) => {
  const driver = new FakeDriver()
  driver.installed = false
  const { passed, open } = gate()
  driver.onInstall = async (onProgress) => {
    onProgress(0.4)
    await passed()
    onProgress(1)
    driver.installed = true
  }
  const { engine } = await setup(t, driver)
  await engine.ok({ type: 'browser.install' })
  await engine.ok({ type: 'browser.install' })
  open()
  while (engine.state.browser.status === 'installing') await sleep(1)
  await engine.ok({ type: 'browser.install' })
  assert.equal(driver.installs, 1)
  assert.deepEqual(
    engine.states.map(({ browser }) => [browser.status, browser.progress]),
    [['missing', null], ['installing', 0], ['installing', 0.4], ['installing', 1], ['ready', null]],
  )
})

test('a failed install can be tried again', async (t) => {
  const driver = new FakeDriver()
  driver.installed = false
  driver.onInstall = () => Promise.reject(new Error('no network'))
  const { engine } = await setup(t, driver)
  await engine.ok({ type: 'browser.install' })
  while (engine.state.browser.status === 'installing') await sleep(1)
  assert.deepEqual(engine.state.browser, { status: 'failed', progress: null, error: 'install_failed' })
  await engine.ok({ type: 'browser.install' })
  assert.equal(driver.installs, 2)
})

test('stop ends a running install and waits for it', async (t) => {
  const driver = new FakeDriver()
  driver.installed = false
  let ended = false
  driver.onInstall = (_onProgress, signal) =>
    new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => {
        ended = true
        reject(new Error('aborted'))
      })
    })
  const { engine } = await setup(t, driver)
  await engine.ok({ type: 'browser.install' })
  assert.equal(await engine.engine.stop(), true)
  assert.equal(ended, true)
})

test('stop closes every browser once and refuses new commands', async (t) => {
  const { engine, driver } = await setup(t)
  for (const name of ['work', 'lab-a']) {
    await engine.ok({ type: 'profile.open', profileId: await engine.create(name) })
  }
  const stopping = Promise.all([engine.engine.stop(), engine.ok({ type: 'shutdown' })])
  await engine.fails({ type: 'profiles.create', name: 'late' }, 'shutting_down')
  assert.deepEqual(await stopping, [true, {}])
  assert.deepEqual(driver.sessions.map((session) => session.closes), [1, 1])
})

test('stop during a launch closes the browser that comes out of it', async (t) => {
  const { engine, driver } = await setup(t)
  const { passed, open } = gate()
  driver.beforeLaunch = passed
  const profileId = await engine.create('work')
  const opening = engine.fails({ type: 'profile.open', profileId }, 'shutting_down')
  await sleep(0)
  const stopping = engine.engine.stop()
  // Let the stop get as far as it can before the launch ends.
  await sleep(20)
  open()
  assert.equal(await stopping, true)
  await opening
  assert.equal(driver.sessions[0]?.closes, 1)
})

test('stop kills a browser that does not close and is then clean', async (t) => {
  const { engine, driver, dataDir } = await setup(t, undefined, { closeLimitMs: 100 })
  for (const name of ['work', 'lab-a']) {
    await engine.ok({ type: 'profile.open', profileId: await engine.create(name) })
  }
  const [stuck, healthy] = driver.sessions
  assert.ok(stuck && healthy)
  stuck.stuck = true
  assert.equal(await engine.engine.stop(), true)
  assert.deepEqual([stuck.kills, healthy.kills], [1, 0])
  await assertLockFree(dataDir, true)
})

for (const browser of ['own', 'chrome'] as const) {
  test(`stop kills a browser whose launch does not return: ${browser}`, async (t) => {
    const { engine, driver, dataDir } = await setup(t, undefined, { closeLimitMs: 100 })
    const profileId = await createKind(engine, browser)
    driver.beforeLaunch = () =>
      new Promise((_resolve, reject) => {
        driver.onKill = () => reject(new LaunchError('unknown'))
      })
    const opening = engine.fails({ type: 'profile.open', profileId }, 'shutting_down')
    await sleep(0)
    assert.equal(await engine.engine.stop(), true)
    await opening
    assert.deepEqual(driver.kills, [{ userDataDir: join(dataDir, 'profiles', profileId), browser }])
  })
}

test('stop waits for a running delete before it frees the lock', async (t) => {
  const { engine, dataDir } = await setup(t)
  const profileId = await engine.create('work')
  const open = holdRemovals(t)
  const deleting = engine.ok({ type: 'profiles.delete', profileId })
  while (engine.state.profiles.length > 0) await sleep(1)

  let stopped = false
  const stopping = engine.engine.stop().then((clean) => {
    stopped = true
    return clean
  })
  await sleep(100)
  assert.equal(stopped, false)
  await assertLockFree(dataDir, false)
  open()
  assert.equal(await stopping, true)
  await deleting
  await assertLockFree(dataDir, true)
})

test('stop keeps the lock when a delete does not end in time', async (t) => {
  const { engine, dataDir } = await setup(t, undefined, { closeLimitMs: 100 })
  const profileId = await engine.create('work')
  const open = holdRemovals(t)
  const deleting = engine.ok({ type: 'profiles.delete', profileId })
  while (engine.state.profiles.length > 0) await sleep(1)
  assert.equal(await engine.engine.stop(), false)
  await assertLockFree(dataDir, false)
  open()
  await deleting
})

test('stop gives up on a browser that can not even be killed', async (t) => {
  const { engine, driver } = await setup(t, undefined, { closeLimitMs: 100 })
  await engine.ok({ type: 'profile.open', profileId: await engine.create('work') })
  const [session] = driver.sessions
  assert.ok(session)
  session.stuck = true
  session.unkillable = true
  assert.equal(await engine.engine.stop(), false)
})

test('settings.update takes every field and shows the port', async (t) => {
  const { engine } = await setup(t)
  const port = pickPort()
  await engine.ok({
    type: 'settings.update',
    token: TOKEN,
    port,
    captureDir: '/tmp/captures',
    defaultProfile: null,
  })
  assert.deepEqual(engine.state.api, { listening: true, port, error: null })
})

test('a second configure and an answer to no question are refused', async (t) => {
  const { engine } = await setup(t)
  await engine.fails({ type: 'configure', protocol: 1, token: TOKEN, port: 7717 }, 'already_configured')
  await engine.fails({ type: 'approval.resolve', requestId: 'r_example', allow: true }, 'approval_not_found')
})

test('an existing data folder gets mode 0700 and an empty tmp/', async (t) => {
  const { engine, dataDir } = await setup(t)
  await engine.engine.stop()
  const { profilesDir, tmpDir } = dataPaths(dataDir)
  writeFileSync(join(tmpDir, 'leftover'), 'x')
  for (const folder of [dataDir, profilesDir]) chmodSync(folder, 0o755)
  await new TestEngine(t, new FakeDriver(), dataDir).start()
  for (const folder of [dataDir, profilesDir]) assert.equal(statSync(folder).mode & 0o777, 0o700)
  assert.deepEqual(readdirSync(tmpDir), [])
})

test('a standalone engine refuses a folder that the app took while it waited for the lock', async (t) => {
  const dataDir = tempDir(t)
  const { lockFile, pidFile, managedMarker } = dataPaths(dataDir)
  const lock = await DataLock.acquire(lockFile, pidFile, 0)
  assert.ok(lock)
  const starting = assert.rejects(new TestEngine(t, new FakeDriver(), dataDir).start(), { code: 'data_dir_managed' })
  await sleep(50)
  writeFileSync(managedMarker, '')
  lock.release()
  await starting
})

test('an engine that waited for the data folder takes the token that the file holds then', async (t) => {
  const dataDir = tempDir(t)
  const { tokenFile } = dataPaths(dataDir)
  writeFileSync(tokenFile, `${TOKEN}\n`, { mode: 0o600 })
  const first = await new TestEngine(t, new FakeDriver(), dataDir, { tokenFile }).start()
  const second = new TestEngine(t, new FakeDriver(), dataDir, { tokenFile })
  const starting = second.start()
  await sleep(50)
  const token = 'new-token-9876543210-9876543210-9876543210'
  replaceToken(tokenFile, token)
  await first.engine.stop()
  await starting
  const agent = new Agent(second.state.api.port)
  const [old, held] = [await agent.call('GET', '/status', { token: TOKEN }), await agent.call('GET', '/status', { token })]
  assert.deepEqual([old.status, held.status], [401, 200])
})
