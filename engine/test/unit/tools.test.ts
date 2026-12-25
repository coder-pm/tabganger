// The tools without the protocol around them, with times that a test can wait for.
import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import { visible } from '../../src/cli/visible.ts'
import { ToolError } from '../../src/client/failures.ts'
import { TIMES } from '../../src/client/times.ts'
import { Tools } from '../../src/client/tools.ts'
import { setEnvironment } from '../helpers/cleanup.ts'
import { TOKEN } from '../helpers/environment.ts'
import type { Played } from '../helpers/played-engine.ts'
import { hold, play } from '../helpers/played-engine.ts'

const TAB = 't_m4q7abk3v5x2'
const PAGE = { url: 'https://forum.example/1', title: 'Knots' }
const HELD = 'If it runs in a terminal window, its output may be held. Tell the user to run `tabganger doctor` here.'
const never = new AbortController().signal

function toolsFor(t: TestContext, { port }: Played, options: Partial<ConstructorParameters<typeof Tools>[0]> = {}): Tools {
  setEnvironment(t, { TABGANGER_URL: `http://127.0.0.1:${port}`, TABGANGER_TOKEN: TOKEN })
  return new Tools({ visible, questionMinutes: null, ...options })
}

const problem = async (work: Promise<string>): Promise<string> => {
  const error = await work.then(
    (text) => assert.fail(text),
    (error: unknown) => error,
  )
  assert.ok(error instanceof ToolError, String(error))
  return error.message
}

test('a call that gets no answer ends after its time', async (t) => {
  const played = await play(t, hold)
  const none = { openMs: 0, readMs: 0, actMs: 0, challengeGraceMs: 0, challengeMs: 0, questionMs: 0, shortMs: 0, spareMs: 0 }
  // Only the time that belongs to the tool is set. A tool that waited for another one would hang up at once.
  const tools = (times: Partial<typeof TIMES>): Tools => toolsFor(t, played, { times: { ...none, ...times } })
  const click = { type: 'click', ref: 'e1' } as const
  for (const [call, form] of [
    [() => tools({ shortMs: 600 }).profiles(never), false],
    [() => tools({ shortMs: 600 }).close({ tab: TAB }, never), false],
    [() => tools({ openMs: 300, challengeGraceMs: 100, challengeMs: 100, spareMs: 100 }).open({ url: PAGE.url, profile: 'work' }, never), false],
    [() => tools({ readMs: 300, challengeGraceMs: 100, challengeMs: 100, spareMs: 100 }).read({ tab: TAB }, never), false],
    [() => tools({ actMs: 200, questionMs: 100, challengeMs: 100, spareMs: 100 }).act({ tab: TAB, actions: [click, click] }, never), true],
  ] as const) {
    const before = played.asked.length
    const started = performance.now()
    assert.equal(await problem(call()), `Tabganger gave no answer in 1 seconds. ${HELD}${form ? ' A form may have been sent. Read the tab before you act again.' : ''}`)
    const ms = performance.now() - started
    assert.ok(ms > 590 && ms < 5_000, String(ms))
    assert.equal(played.asked.length, before + 1)
  }
})

test('a program that takes the connection and says nothing gets no token', async (t) => {
  const played = await play(t)
  played.firstReply = hold
  assert.equal(await problem(toolsFor(t, played, { firstCallMs: 200 }).profiles(never)), `Tabganger took the connection and gave no answer in 0 seconds. ${HELD}`)
  assert.deepEqual([played.asked, played.first.length], [[], 1])
})

test('the pages of the last 20 tabs are kept', async (t) => {
  const played = await play(t, { status: 200, body: { ...PAGE, snapshot: 'x\n'.repeat(15_000) } })
  const tools = toolsFor(t, played)
  const tabs = Array.from({ length: 21 }, (_, n) => `t_aaaaaaaaaaa${String.fromCharCode(97 + n)}`)
  const [first = '', second = '', ...rest] = tabs
  for (const tab of tabs.slice(0, 20)) await tools.read({ tab }, never)
  // Read again, so that the second one is the oldest.
  await tools.read({ tab: first }, never)
  await tools.read({ tab: tabs[20] ?? '' }, never)
  assert.equal(await problem(tools.read({ tab: second, part: 2 }, never)), 'The page may have changed. Read the tab again without `part`.')
  for (const tab of [first, ...rest]) assert.match(await tools.read({ tab, part: 2 }, never), /, part 2 of 2, /)
})
