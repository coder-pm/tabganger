import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import type { ApprovalRequest } from '../../src/protocol.ts'
import type { Acting } from '../helpers/acting.ts'
import { startActing } from '../helpers/acting.ts'
import { tempDir } from '../helpers/cleanup.ts'
import { waitFor } from '../helpers/wait.ts'
import { given } from '../site/server.ts'

const click = (selector: string): object => ({ type: 'click', selector })
/** One click sends two forms. Their answers come into a frame, so that the page stays. */
const TWO = given(`<form id="f" method="post" action="/posted" target="x"><input name="t" value="1"></form>
  <form id="g" method="post" action="/posted" target="x"><input name="u" value="2"></form><iframe name="x"></iframe><button id="go" type="button">Go</button>
  <script>document.getElementById('go').onclick = () => { for (const id of ['f', 'g']) document.getElementById(id).requestSubmit() }</script>`)
/** What a question has left. It has come just now. */
const leftOf = ({ expiresAt }: ApprovalRequest): number => Date.parse(expiresAt) - Date.now()
const bodies = ({ site }: Acting): string[] => site.posts.map(({ body }) => body)
/** The questions that have ended without an answer. */
const closed = ({ engine }: Acting): string[] => engine.messages.filter((message) => message.type === 'approval.closed').map(({ reason }) => reason)

function assertBetween(value: number, least: number, most: number): void {
  assert.ok(value > least && value <= most, `${value} is not between ${least} and ${most}`)
}

test('the questions of a call share the time that it names and have the usual one each without it', async (t) => {
  const acting = await startActing(t)
  for (const [fields, first, second] of [
    [{ approvalTimeoutMs: 60_000 }, 60_000, 57_000],
    [{}, 120_000, 120_000],
  ] as const) {
    const asked = acting.questions.length
    await acting.open(TWO)
    const call = acting.act([click('#go')], fields)
    const one = await acting.question(asked)
    assertBetween(leftOf(one), first - 1_000, first)
    await sleep(3_000)
    await acting.answer(one, true)
    const two = await acting.question(asked + 1)
    // The time between the questions is not taken off.
    assertBetween(leftOf(two), second - 1_000, second)
    await acting.answer(two, true)
    await call
  }
})

test('the time of a call that fills a form is for its question', async (t) => {
  const acting = await startActing(t)
  await acting.open('/submit')
  const denied = acting.formFails(403, 'approval_denied', { fields: [{ selector: '#title', value: 'x' }], submit: { selector: '#save' }, approvalTimeoutMs: 1_500_000 })
  const question = await acting.question()
  assertBetween(leftOf(question), 1_499_000, 1_500_000)
  await acting.answer(question, false)
  await denied
})

test('nobody is asked when the questions before have used up the time', async (t) => {
  // The time of day stands still, so an answer is never late.
  const now = Date.now()
  const acting = await startActing(t, {}, { now: () => now })
  await acting.open(TWO)
  const failure = acting.fails(408, 'approval_timeout', [click('#go')], { approvalTimeoutMs: 1_000 })
  const question = await acting.question()
  // The engine is in this process. It is too busy for its timer until the answer is there.
  for (const end = performance.now() + 1_100; performance.now() < end; );
  await acting.answer(question, true)
  assert.equal((await failure).submitted, true)
  assert.deepEqual([bodies(acting), acting.questions.length, closed(acting)], [['t=1'], 1, []])
})

test('the time in which the computer sleeps during a question counts for the questions after it', async (t) => {
  let slept = 0
  const acting = await startActing(t, {}, { now: () => Date.now() + slept })
  await acting.open(TWO)
  const began = Date.now()
  const call = acting.act([click('#go')], { approvalTimeoutMs: 1_500_000 })
  const one = await acting.question()
  slept = 1_440_000
  await acting.answer(one, true)
  const two = await acting.question(1)
  // Without the sleep the second question would have 1,440,000 ms more. The rest of the room is for a slow
  // computer, which needs seconds for the click before the first question.
  assertBetween(Date.parse(two.expiresAt) - began, 1_440_000, 1_560_000)
  await acting.answer(two, true)
  await call
  assert.deepEqual(bodies(acting), ['t=1', 'u=2'])
})

test('an upload takes its time from the same budget as a press', async (t) => {
  const acting = await startActing(t)
  const path = join(tempDir(t), 'file.txt')
  writeFileSync(path, 'x')
  await acting.open(given('<textarea id="t">hello</textarea><button id="b" type="button">B</button><input id="file" type="file">'))
  const call = acting.act([click('#b'), { type: 'upload', selector: '#file', path }], { approvalTimeoutMs: 60_000 })
  const press = await acting.question()
  await sleep(3_000)
  await acting.answer(press, true)
  const upload = await acting.question(1)
  assert.deepEqual([press.kind, upload.kind], ['submit', 'upload'])
  assertBetween(leftOf(upload), 56_000, 57_000)
  await acting.answer(upload, true)
  await call
})

test('the guard in a page that waits for the next one stays for what is left of the time for questions', async (t) => {
  const acting = await startActing(t, { challengeGraceMs: 100 })
  // The press empties the field, so the next one is not asked about.
  await acting.open(
    given(`<textarea id="t">hello</textarea><button id="b" type="button">B</button><button id="go" type="button">Go</button>
      <form id="f" method="post" action="/posted"><input name="t" value="1"></form>
      <script>const by = (id) => document.getElementById(id); by('b').onclick = () => { by('t').value = '' }
      by('go').onclick = () => { location = '/silent'; setTimeout(() => by('f').requestSubmit(), 16500) }</script>`),
  )
  const call = acting.act([click('#b'), click('#go')], { timeoutMs: 14_000, challengeTimeoutMs: 0, approvalTimeoutMs: 6_000 })
  const question = await acting.question()
  await sleep(5_000)
  await acting.answer(question, true)
  await call
  assert.deepEqual(acting.site.posts, [])
  // The answer comes about 10.5 seconds after the second click, so the page sends about 6 seconds after it.
  await waitFor('the post', () => acting.site.posts.length === 1, 9_000)
})

test('an Allow after the end of the question sends nothing and a Deny is a Deny', async (t) => {
  let late = 0
  const acting = await startActing(t, {}, { now: () => Date.now() + late })
  await acting.open('/submit')
  const outcomes = (): unknown[] =>
    readFileSync(join(acting.dataDir, 'activity.log'), 'utf8')
      .split('\n')
      .slice(0, -1)
      .map((line) => JSON.parse(line) as Record<string, string>)
      .map(({ action, outcome }) => [action, outcome])

  const failure = acting.fails(408, 'approval_timeout', [click('#save')])
  const first = await acting.question()
  late = 120_001
  await acting.engine.fails({ type: 'approval.resolve', requestId: first.requestId, allow: true }, 'approval_not_found')
  await failure
  assert.deepEqual(closed(acting), ['timeout'])
  assert.deepEqual(acting.engine.state.approvals, [])

  late = 0
  const denied = acting.fails(403, 'approval_denied', [click('#save')])
  const second = await acting.question(1)
  late = 120_001
  await acting.answer(second, false)
  await denied
  assert.deepEqual(closed(acting), ['timeout'])
  await sleep(200)
  assert.deepEqual(acting.site.posts, [])
  await waitFor('the lines', () => outcomes().length >= 6)
  assert.deepEqual(outcomes().slice(1), [
    ['approval.asked', 'ok'],
    ['action.click', 'approval_timeout'],
    ['approval.asked', 'ok'],
    ['approval.denied', 'ok'],
    ['action.click', 'approval_denied'],
  ])
})
