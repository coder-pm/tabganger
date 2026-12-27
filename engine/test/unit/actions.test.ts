import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import type { ActionTools } from '../../src/actions.ts'
import { known } from '../../src/actions.ts'
import { ApiError } from '../../src/api/errors.ts'
import { runForm } from '../../src/form.ts'
import type { Step } from '../../src/jobs.ts'
import { PAGE_KEEPS_CHANGING } from '../../src/page-call.ts'
import type { Failure } from '../helpers/api.ts'
import { Agent } from '../helpers/api.ts'
import { tempDir } from '../helpers/cleanup.ts'
import { FakeDriver } from '../helpers/fake-driver.ts'
import { TestEngine } from '../helpers/in-process.ts'
import { captureLog } from '../helpers/log.ts'

type Call = (status: number, code: string, body: unknown) => Promise<Failure>

/** Calls on a tab that does not exist. A body that passes gets 404. */
async function setup(t: TestContext): Promise<Call> {
  const engine = await new TestEngine(t, new FakeDriver(), tempDir(t)).start()
  const agent = new Agent(engine.state.api.port)
  return (status, code, body) => agent.fails(status, code, 'POST', '/tabs/t_example/actions', { body })
}

const click = { type: 'click', ref: 'e1' }

test('actions with the fields of their type pass', async (t) => {
  const call = await setup(t)
  const good = [
    click,
    { type: 'click', selector: '#a' },
    { type: 'type', ref: 'e1', text: '' },
    { type: 'type', selector: '#a', text: 'x', clear: false },
    { type: 'select', ref: 'e1', value: '' },
    { type: 'select', selector: '#a', label: 'A' },
    { type: 'upload', ref: 'f1e1', path: '/tmp/a' },
    { type: 'scroll', dy: -300 },
    { type: 'scroll', ref: 'e1' },
    { type: 'scroll', selector: '#a' },
    { type: 'press', key: 'Enter' },
    { type: 'wait', ms: 30_000 },
    { type: 'wait', selector: '#a' },
    { type: 'wait', selector: '#a', state: 'hidden' },
    { type: 'wait', for: 'load' },
    { type: 'wait', text: 'x' },
    { type: 'wait', text: 'x'.repeat(200) },
    { type: 'wait', ref: 'e1', state: 'hidden' },
    { type: 'wait', ref: 'f1e1', state: 'detached' },
  ]
  await call(404, 'tab_not_found', { actions: good, timeoutMs: 300_000 })
  await call(404, 'tab_not_found', { actions: Array(50).fill(click) })
})

test('a wrong action is refused with its position', async (t) => {
  const call = await setup(t)
  const bad: Array<[object | string, RegExp]> = [
    [{ ...click, 'secret-marker': 1 }, /a field this call does not take/],
    [{ type: 'press', key: 'Enter', ref: 'e1' }, /a field this call does not take/],
    [{ type: 'click', text: 'x', ref: 'e1' }, /a field this call does not take/],
    [{ type: 'secret-marker' }, /type of an action/],
    [{ ref: 'e1' }, /"type" is missing|type of an action/],
    ['secret-marker', /must be a JSON object/],
    [{ type: 'click', ref: 7 }, /"ref" must be string/],
    [{ type: 'type', ref: 'e1' }, /"text" is missing/],
    [{ type: 'type', ref: 'e1', text: 7 }, /"text" must be string/],
    [{ type: 'type', ref: 'e1', text: 'x', clear: 'no' }, /"clear" must be boolean/],
    [{ type: 'press' }, /"key" is missing/],
    [{ type: 'upload', ref: 'e1' }, /"path" is missing/],
    [{ type: 'upload', ref: 'e1', path: 'secret-marker' }, /must be absolute/],
    [{ type: 'scroll', dy: 1.5 }, /"dy" must be integer/],
    [{ type: 'scroll', dy: 100_001 }, /"dy" must be <= 100000/],
    [{ type: 'scroll', dy: -100_001 }, /"dy" must be >= -100000/],
    [{ type: 'wait', ms: 30_001 }, /"ms" must be <= 30000/],
    [{ type: 'wait', ms: -1 }, /"ms" must be >= 0/],
    [{ type: 'wait', selector: '#a', state: 'gone' }, /"state" must be equal to one of/],
    [{ type: 'wait', for: 'ever' }, /"for" must be equal to one of/],
    [{ type: 'click', ref: 'e1', selector: '#a' }, /either "ref" or "selector"/],
    [{ type: 'type', ref: 'e1', selector: '#a', text: 'x' }, /either "ref" or "selector"/],
    [{ type: 'click' }, /either "ref" or "selector"/],
    [{ type: 'upload', path: '/tmp/a' }, /either "ref" or "selector"/],
    [{ type: 'select', ref: 'e1' }, /either "value" or "label"/],
    [{ type: 'select', ref: 'e1', value: 'a', label: 'A' }, /either "value" or "label"/],
    [{ type: 'scroll' }, /one of "dy", "ref" or "selector"/],
    [{ type: 'scroll', dy: 1, ref: 'e1' }, /one of "dy", "ref" or "selector"/],
    [{ type: 'wait' }, /one of "ms", "text", "selector", "ref" or "for"/],
    [{ type: 'wait', ms: 1, for: 'load' }, /one of "ms", "text", "selector", "ref" or "for"/],
    [{ type: 'wait', text: 'secret-marker', selector: '#a' }, /one of "ms", "text", "selector", "ref" or "for"/],
    [{ type: 'wait', ref: 'e1', selector: '#a', state: 'hidden' }, /one of "ms", "text", "selector", "ref" or "for"/],
    [{ type: 'wait', ms: 1, state: 'hidden' }, /"state" needs a "selector"/],
    [{ type: 'wait', text: 'secret-marker', state: 'hidden' }, /"state" needs a "selector"/],
    [{ type: 'wait', text: '' }, /"text" must NOT have fewer than 1/],
    [{ type: 'wait', text: 'secret-marker'.repeat(16) }, /"text" must NOT have more than 200/],
    [{ type: 'wait', text: ' \n' }, /only spaces/],
    [{ type: 'wait', ref: 'e1' }, /"state" "hidden" or "detached"/],
    [{ type: 'wait', ref: 'e1', state: 'visible' }, /"state" "hidden" or "detached"/],
    [{ type: 'press', key: 'Control+V' }, /can not be pressed/],
  ]
  for (const [action, reason] of bad) {
    const { message, index } = await call(400, 'bad_request', { actions: [click, action] })
    assert.match(message, reason, JSON.stringify(action))
    assert.equal(index, 1, JSON.stringify(action))
    assert.ok(!message.includes('secret-marker'))
  }
})

test('a list has 1 to 50 actions', async (t) => {
  const call = await setup(t)
  assert.match((await call(400, 'bad_request', { actions: Array(51).fill(click) })).message, /more than 50/)
  assert.match((await call(400, 'bad_request', { actions: [] })).message, /fewer than 1/)
  assert.match((await call(400, 'bad_request', {})).message, /"actions" is missing/)
  assert.match((await call(400, 'bad_request', { actions: click })).message, /"actions" must be array/)
  await call(400, 'bad_request', { actions: [click], timeoutMs: 300_001 })
})

const GONE = [
  'elementHandle.evaluate: Target page, context or browser has been closed',
  'elementHandle.evaluate: Execution context was destroyed, most likely because of a navigation',
  'Protocol error (Runtime.callFunctionOn): Cannot find context with specified id',
  'elementHandle.evaluate: Frame was detached',
  'frame.frameElement: Frame has been detached.',
  PAGE_KEEPS_CHANGING,
]

test('an error of the library about a document that is gone is page_changed while the tab is open', async (t) => {
  const log = captureLog(t)
  const step: Step = (work) => work()
  for (const message of GONE) {
    const { code, message: text } = await known(new Error(message), 'click', step)
    assert.equal(code, 'page_changed', message)
    assert.match(text, /^The action could not be finished\..*Read the content again/)
  }
  assert.equal(log(), '')
})

test('a document that goes away in the look for a challenge before a form is page_changed too', async () => {
  const notes: unknown[] = []
  const step: Step = (work) => work()
  const passChallenge = (): Promise<never> => Promise.reject(new Error(GONE[1]))
  const tools = { step, passChallenge, note: (...what: unknown[]) => void notes.push(what) } as unknown as ActionTools<object>
  const error: unknown = await runForm({ fields: [], submit: false }, tools).catch((error: unknown) => error)
  assert.ok(error instanceof ApiError)
  assert.equal(error.code, 'page_changed')
  assert.deepEqual(notes, [['form.fill', error]])
})

test('every other error of the library is internal and leaves a line without its text', async (t) => {
  const log = captureLog(t)
  const step: Step = (work) => work()
  for (const error of [new Error('elementHandle.evaluate: secret-marker'), 'secret-marker', undefined]) {
    assert.equal((await known(error, 'click', step)).code, 'internal')
  }
  assert.equal(log().match(/ error an action failed type=click /g)?.length, 3)
  assert.ok(!log().includes('secret-marker'))
})

test('a tab that is closed keeps its own answer, whatever the library says', async () => {
  const closed = new ApiError('tab_not_found', 'closed')
  const step: Step = () => Promise.reject(closed)
  for (const message of [...GONE, 'another']) assert.equal(await known(new Error(message), 'click', step), closed)
})
