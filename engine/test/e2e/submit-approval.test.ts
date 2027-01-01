import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { callPage, install } from '../../src/page-call.ts'
import type { ApprovalRequest } from '../../src/protocol.ts'
import type { SummaryField } from '../../src/submit-summary.ts'
import { startActing } from '../helpers/acting.ts'
import { captureLog } from '../helpers/log.ts'
import type { Page } from '../helpers/user.ts'
import { waitFor } from '../helpers/wait.ts'
import { given } from '../site/server.ts'

const click = (selector: string): object => ({ type: 'click', selector })
const fieldsOf = ({ summary }: ApprovalRequest): SummaryField[] => summary.fields as SummaryField[]

test('the question shows what is sent and the site gets it once after Allow', async (t) => {
  const acting = await startActing(t)
  await acting.open('/submit?private-query')
  const call = acting.act([click('#delete')], { timeoutMs: 10_000 })
  const question = await acting.question()
  assert.deepEqual(question, {
    ...question,
    kind: 'submit',
    profileId: acting.profileId,
    profileName: 'work',
    url: `${acting.site.url}/submit`,
    summary: {
      target: `${acting.site.url}/deleted`,
      method: 'POST',
      submitter: { label: 'Delete account', name: 'action', value: 'delete' },
      fields: [
        { name: 'title', label: 'Title', type: 'text', value: 'Hello', length: 5, masked: false, hidden: false },
        { name: 'ticket', label: '', type: 'hidden', value: 'h1', length: 2, masked: false, hidden: true },
        { name: 'agree', label: 'Agree', type: 'checkbox', value: 'yes', length: 3, masked: false, hidden: false, checked: false },
        { name: 'chat', label: 'Chat', type: 'textarea', value: 'hi', length: 2, masked: false, hidden: false },
      ],
    },
  })
  // What a form holds is in no other message.
  const { requestId, kind, profileId, profileName, url, expiresAt } = question
  assert.deepEqual(acting.engine.state.approvals, [{ requestId, kind, profileId, profileName, url, expiresAt, summary: {} }])
  // The time of the user does not count. This is more than the call has.
  await sleep(10_200)
  assert.deepEqual(acting.site.posts, [])
  await acting.answer(question, true)
  assert.equal((await call).results[0]?.submitted, true)
  assert.deepEqual(acting.site.posts, [{ path: '/deleted', body: 'title=Hello&ticket=h1&action=delete' }])
})

test('without an answer nothing is sent', async (t) => {
  const acting = await startActing(t, { approvalMs: 300 })
  await acting.open('/submit')
  const { tabId, index } = await acting.fails(408, 'approval_timeout', [click('#agree'), click('#save')])
  assert.deepEqual([tabId, index], [acting.tabId, 1])
  await sleep(200)
  assert.deepEqual(acting.site.posts, [])
})

test('the question ends with its client and a second call does not wait for the answer', async (t) => {
  const acting = await startActing(t)
  await acting.open('/submit')
  const client = new AbortController()
  const body = { actions: [click('#save')] }
  const gone = acting.agent.call('POST', `/tabs/${acting.tabId}/actions`, { body, signal: client.signal })
  await acting.question()
  assert.equal((await acting.fails(409, 'approval_pending', [click('#agree')])).tabId, acting.tabId)
  await acting.formFails(409, 'approval_pending', { fields: [{ selector: '#title', value: 'x' }] })
  client.abort()
  await assert.rejects(gone)
  await waitFor('the end of the question', () => acting.engine.messages.some((message) => message.type === 'approval.closed' && message.reason === 'client_gone'))
  await acting.act([click('#agree')])
  assert.deepEqual([acting.site.posts, acting.questions.length], [[], 1])
})

const byId = (id: string, change: string) => (page: Page) => page.evaluate(`document.getElementById('${id}')${change}`)
const CHANGES: Array<[string, (page: Page) => Promise<unknown>]> = [
  ['a field', byId('title', `.value = 'Other'`)],
  ['the box of a field', byId('agree', '.checked = true')],
  ['a hidden field', byId('ticket', `.value = 'h2'`)],
  ['the label of a field', (page) => page.evaluate(`document.querySelector('label[for=title]').textContent = 'Other'`)],
  ['the value of the button', byId('save', `.value = 'other'`)],
  ['the name of the button', byId('save', `.name = 'other'`)],
  ['the label of the button', byId('part', `.textContent = 'Other'`)],
  ['the target of the button', byId('save', `.setAttribute('formaction', '/other')`)],
  ['the target of the form', byId('form', `.setAttribute('action', '/other')`)],
  ['the method of the form', byId('form', `.setAttribute('method', 'get')`)],
  ['a new field', byId('form', `.insertAdjacentHTML('beforeend', '<input type="hidden" name="more" value="1">')`)],
  ['a button that is gone', byId('save', '.remove()')],
  ['a form that is gone', byId('form', '.remove()')],
  ['the address of the page', (page) => page.evaluate(`history.pushState(null, '', '/submit?other')`)],
  ['a page that was loaded again', (page) => page.reload()],
]

test('an answer is worth nothing when something changed while the user was asked', async (t) => {
  const acting = await startActing(t)
  for (const [what, change] of CHANGES) {
    await t.test(what, async () => {
      const page = await acting.open('/submit')
      const call = acting.fails(409, 'approval_stale', [click('#save')])
      const question = await acting.question(acting.questions.length)
      await change(page)
      await acting.answer(question, true)
      assert.match((await call).message, /The engine did not send the form\. A script of the page can still send it\./)
    })
  }
  await t.test('a frame that is gone', async () => {
    const page = await acting.open('/submit')
    const call = acting.fails(409, 'approval_stale', [{ type: 'click', ref: await acting.ref('button', 'Send frame') }])
    const question = await acting.question(acting.questions.length)
    assert.equal(question.summary.frame, `${acting.site.url}/submit/frame`)
    await page.evaluate(`document.getElementById('frame').remove()`)
    await acting.answer(question, true)
    await call
  })
  await t.test('the address of the page around the frame', async () => {
    const page = await acting.open('/submit')
    const call = acting.fails(409, 'approval_stale', [{ type: 'click', ref: await acting.ref('button', 'Send frame') }])
    const question = await acting.question(acting.questions.length)
    await page.evaluate(`history.pushState(null, '', '/submit?other')`)
    await acting.answer(question, true)
    await call
  })
  await t.test('a held form', async () => {
    const page = await acting.open('/submit/scripts')
    const call = acting.fails(409, 'approval_stale', [{ type: 'select', selector: '#sort', value: 'b' }])
    const question = await acting.question(acting.questions.length)
    await page.evaluate(`document.querySelector('[name=title]').value = 'Other'`)
    await acting.answer(question, true)
    await call
  })
  await t.test('the focus', async () => {
    const page = await acting.open('/submit')
    await page.focus('#search')
    const call = acting.fails(409, 'approval_stale', [{ type: 'press', key: 'Enter' }])
    const question = await acting.question(acting.questions.length)
    await page.focus('#title')
    await acting.answer(question, true)
    await call
  })
  await sleep(200)
  assert.deepEqual(acting.site.posts, [])
})

test('an answer for Enter in one field is not for another field', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open(given('<input id="one" value="1"><input id="two" value="1">'))
  await page.focus('#one')
  const frame = page.mainFrame()
  await install(frame)
  const isAllowed = async (): Promise<boolean> => (await callPage(frame, 'focused', 'Enter')).allowed
  assert.equal(await isAllowed(), false)
  const question = await callPage(frame, 'question')
  assert.ok(question)
  assert.equal(await callPage(frame, 'allow', question.id), true)
  assert.equal(await isAllowed(), true)
  // The page moves the focus right before the key.
  await page.focus('#two')
  assert.equal(await isAllowed(), false)
})

test('the summary has every field and no secret', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open('/submit/summary')
  await page.setInputFiles('#file', [
    { name: 'a.txt', mimeType: 'text/plain', buffer: Buffer.from('file-marker') },
    { name: 'b.txt', mimeType: 'text/plain', buffer: Buffer.from('b') },
  ])
  const deny = async (selector: string): Promise<ApprovalRequest> => {
    const call = acting.fails(403, 'approval_denied', [click(selector)])
    const question = await acting.question(acting.questions.length)
    await acting.answer(question, false)
    await call
    return question
  }
  const [save, remove] = [await deny('#save'), await deny('#delete')]
  assert.deepEqual([save.summary.target, save.summary.method, save.summary.submitter], [`${acting.site.url}/posted`, 'POST', { label: 'Save', name: 'action', value: 'save' }])
  assert.deepEqual([remove.summary.target, remove.summary.method, remove.summary.submitter], [`${acting.site.url}/deleted`, 'GET', { label: 'Delete account', name: 'action', value: 'delete' }])

  const all = JSON.stringify(acting.engine.messages)
  for (const marker of ['pw-marker', 'cvv-marker', 'file-marker', '"month-marker']) assert.ok(!all.includes(marker), marker)
  const field = (name: string): Partial<SummaryField> => fieldsOf(save).find((one) => one.name === name) ?? {}
  assert.deepEqual([field('long').value, field('long').length], ['l'.repeat(5_000), 5_000])
  assert.deepEqual([field('longer').value, field('longer').length], ['m'.repeat(10_000), 20_000])
  assert.deepEqual([field('hidden').value, field('hidden').hidden], ['hidden-value', true])
  assert.deepEqual([field('pw').masked, field('pw').label, field('pw').length], [true, 'Password', 9])
  assert.deepEqual([field('card_cvv').masked, field('exp').masked], [true, true])
  assert.deepEqual([field('off').checked, field('on').checked], [false, true])
  assert.deepEqual([field('locked').disabled, field('unseen').hidden, field('several').value], [true, true, 'x, z'])
  assert.deepEqual(field('several').label, 'Several')
  assert.deepEqual(field('file').files, [{ name: 'a.txt', size: 11 }, { name: 'b.txt', size: 1 }])
  // The page keeps the value of its own kind of field to itself.
  assert.deepEqual([field('own').type, 'value' in field('own')], ['x-field', false])
})

test('a very large form is cut', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open('/submit/summary')
  await page.evaluate(`document.getElementById('form').insertAdjacentHTML('afterbegin', Array.from({ length: 600 }, (_, n) => '<input type="hidden" name="n' + n + '" value="' + 'v'.repeat(9000) + '">').join(''))`)
  const call = acting.fails(403, 'approval_denied', [click('#save')])
  const question = await acting.question()
  await acting.answer(question, false)
  await call
  assert.equal(fieldsOf(question).length, 500)
  assert.deepEqual([question.summary.moreFields, question.summary.cut], [113, true])
  assert.equal(fieldsOf(question)[0]?.length, 9_000)
  assert.ok(Buffer.byteLength(JSON.stringify(question)) < 1_000_000)
})

test('nothing about a form is in the log', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open('/submit')
  await page.evaluate(`{
    const by = (id) => document.getElementById(id)
    by('title').name = 'log-marker'; by('title').value = 'log-marker'; by('part').textContent = 'log-marker'; by('form').action = '/log-marker'
  }`)
  const log = captureLog(t)
  for (const allow of [false, true]) {
    const call = allow ? acting.act([click('#save')]) : acting.fails(403, 'approval_denied', [click('#save')])
    await acting.answer(await acting.question(acting.questions.length), allow)
    await call
  }
  assert.deepEqual(acting.site.posts.map(({ path }) => path), ['/log-marker'])
  await acting.open('/submit/kinds')
  await acting.form({ fields: [{ selector: '#name', value: 'log-marker' }] })
  await acting.formFails(404, 'element_not_found', { fields: [{ selector: '#log-marker', value: 'log-marker' }] })
  assert.match(log(), /route=\/v1\/tabs\/:id\/actions status=200/)
  assert.ok(!log().includes('log-marker'), log())
})

test('the question has the value of a secret field nowhere', async (t) => {
  const acting = await startActing(t)
  const secret = 'Zq9-mark+er(1)'
  const page = await acting.open(
    given(`<form method="post" action="/posted?again=${encodeURIComponent(secret)}">
      <label for="login">Password ${secret}</label><input id="login" type="password" name="login" value="${secret}">
      <input type="hidden" name="password" value="hidden-marker"><input name="copy" value="${secret}"><input name="note" aria-label="Not ${secret}" value="note">
      <button id="show" type="button" onclick="document.getElementById('login').type = 'text'">Show</button>
      <button id="send" name="b" value="v ${secret}">Send ${secret}</button></form>`),
  )
  await acting.act([{ type: 'click', selector: '#show' }])
  assert.equal(await page.getAttribute('#login', 'type'), 'text')
  const call = acting.act([click('#send')])
  const question = await acting.question()
  await acting.answer(question, true)
  await call
  const summary = JSON.stringify(question.summary)
  for (const trace of ['Zq9', 'mark', 'hidden-marker']) assert.ok(!summary.includes(trace), summary)
  assert.deepEqual(fieldsOf(question).map(({ name, label, masked, length }) => [name, label, masked, length]), [
    ['login', 'Password', true, 14],
    ['password', '', true, 13],
    ['copy', '', true, 14],
    ['note', 'Not', false, 4],
  ])
  // The site gets everything.
  assert.equal(new URLSearchParams(acting.site.posts[0]?.body).get('login'), secret)
})
