import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { onCleanup } from '../helpers/cleanup.ts'
import { click, page, type } from '../helpers/presses.ts'
import type { TerminalProcess } from '../helpers/terminal-process.ts'
import { startTerminal } from '../helpers/terminal-process.ts'
import type { Site } from '../site/server.ts'
import { startSite } from '../site/server.ts'

const FORM = page(`<form method="post" action="/posted"><input name="title" value="Hello" aria-label="Title"><button id="send">Send it</button></form>`)
/** The page stays for the next question. */
const COMPOSER = '/composers/forum'

/** Longer than a question has to be on the screen before it can be allowed. */
const read = (): Promise<void> => sleep(1_100)

async function startWithSite(t: TestContext): Promise<{ terminal: TerminalProcess; site: Site; host: string }> {
  const site = await startSite()
  onCleanup(t, () => site.close())
  const terminal = await startTerminal(t, { overrides: { limits: { pace: 0.05, submitMs: 50 } } })
  await terminal.answers('profile create work', 'The profile work is there.')
  return { terminal, site, host: new URL(site.url).host }
}

/** What comes of a call: the status, or the code of the error. */
async function act(terminal: TerminalProcess, tabId: string, actions: object[], fields: object = {}): Promise<number | string> {
  const { status, body } = await terminal.agent.call('POST', `/tabs/${tabId}/actions`, { body: { actions, ...fields } })
  return status === 200 ? 200 : (body as { error: { code: string } }).error.code
}

test('the user opens a profile, allows a post and denies a form at the prompt', async (t) => {
  const { terminal, site, host } = await startWithSite(t)
  await terminal.answers('profile open WORK', 'The window of the profile work is open.')
  await terminal.answers('status', '- work: running, asks before')

  const { id } = await terminal.agent.openTab('work', site.url + COMPOSER)
  const text = `${'A long reply. '.repeat(60)}The end.`
  const posted = act(terminal, id, [type('#text', text), click('#post')])
  const question = await terminal.shows(/Type `allow 1` or `deny 1`/)
  assert.match(question, /Question 1: a press that can send texts\nAn agent wants to press this\. The page can then send the texts below\.\nPressed:\n {2}\| Post\nRole:\n {2}\| button\nNear:\n {2}\| Reply\n/)
  assert.ok(question.replaceAll('\n  | ', '').includes(text))
  assert.deepEqual(site.posts, [])
  await read()
  await terminal.answers('allow 1', 'Question 1 allowed. The post is not sent if the page has changed. Then the agent is told and this window shows nothing.\n')
  assert.equal(await posted, 200)
  assert.deepEqual(site.posts.map(({ body }) => body), [text])

  await terminal.agent.navigate(id, site.url + FORM)
  const sent = act(terminal, id, [click('#send')])
  const form = await terminal.shows(/Question 2: a form[\s\S]*Type `allow 2`/)
  assert.ok(form.includes(`\nQuestion 2 for the profile work on ${host} is about a form.\nThe data goes to ${host}, the site of the page.\n`))
  assert.match(form, /\nButton:\n {2}\| Send it\n/)
  await terminal.answers('deny 2', 'Question 2 denied.\n')
  assert.equal(await sent, 'approval_denied')
  assert.equal(site.posts.length, 1)

  await terminal.answers('profile close work', 'The profile work is closed.')
  terminal.type('stop')
  assert.deepEqual(await terminal.exited, { code: 0, signal: null })
  assert.equal(terminal.stderr, '')
})

test('show prints a hidden field in full and an allowed form is sent', async (t) => {
  const { terminal, site } = await startWithSite(t)
  const hidden = `${'x'.repeat(600)}THE-END`
  const form = page(`<form method="post" action="/posted"><input type="hidden" name="h" value="${hidden}"><button id="send">Send it</button></form>`)
  const { id } = await terminal.agent.openTab('work', site.url + form)
  const sent = act(terminal, id, [click('#send')])
  assert.doesNotMatch(await terminal.shows('Type `allow 1`'), /THE-END/)
  assert.ok((await terminal.answers('show 1', 'Type `allow 1`')).replaceAll('\n  | ', '').includes(hidden))
  await read()
  await terminal.answers('allow 1', 'Question 1 allowed. The form is not sent if the page has changed. Then the agent is told and this window shows nothing.\n')
  assert.equal(await sent, 200)
  assert.equal(site.posts.length, 1)
})

test('a question that waits runs out, and one whose tab closes or whose profile is renamed says so', async (t) => {
  const { terminal, site, host } = await startWithSite(t)
  await terminal.answers('profile create lab-a', 'The profile lab-a is there.')
  const open = async (profile = 'work'): Promise<string> => (await terminal.agent.openTab(profile, site.url + FORM)).id
  const [first, second, third] = [await open(), await open(), await open('lab-a')]
  const calls = [act(terminal, first, [click('#send')])]
  await terminal.shows('Question 1: a form')
  calls.push(act(terminal, second, [click('#send')], { approvalTimeoutMs: 1_000 }))
  await terminal.shows(`\nQuestion 2 for the profile work on ${host} ran out before it was shown.\n`)
  calls.push(act(terminal, third, [click('#send')]))
  await terminal.shows('Question 3 waits until')
  assert.equal((await terminal.agent.call('DELETE', `/tabs/${first}`)).status, 204)
  await terminal.shows(/\nQuestion 1 has ended: the tab was closed\.\n[\s\S]*Question 3: a form/)
  await terminal.answers('profile close lab-a', 'Question 3 has ended: the tab was closed.\nThe profile lab-a is closed.\n')
  assert.deepEqual((await Promise.all(calls)).slice(0, 2), ['tab_not_found', 'approval_timeout'])

  // The question shows a name that is no longer true.
  const renamed = act(terminal, second, [click('#send')])
  await terminal.shows('Question 4: a form')
  const rename = terminal.agent.call('PATCH', '/profiles/work', { body: { name: 'new' } })
  await terminal.shows('Question 5 waits until')
  await terminal.answers('show 5', 'Question 5: a new name')
  await read()
  await terminal.answers('allow 5', 'Question 4 has ended: the page changed or the profile got another name.\n')
  assert.deepEqual([await renamed, (await rename).status], ['approval_stale', 200])
})
