import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Acting } from '../helpers/acting.ts'
import { opensAtKey, startActing } from '../helpers/acting.ts'
import type { Page } from '../helpers/user.ts'
import { waitFor } from '../helpers/wait.ts'

const FIELDS = [
  { selector: '#name', value: 'Ada' },
  { selector: '#notes', value: 'one\ntwo' },
  { selector: '#agree', value: true },
  { selector: '#news', value: false },
  { selector: '#blue', value: true },
  { selector: '#size', value: 'Medium' },
]
const SENT = 'name=Ada&notes=one%0D%0Atwo&agree=on&colour=blue&size=m&file=&action=send'

const nothingTyped = async (page: Page): Promise<void> => assert.equal(await page.inputValue('#name'), '')

async function answerNext(acting: Acting, allow: boolean): Promise<void> {
  await acting.answer(await acting.question(acting.questions.length), allow)
}

test('a form is filled in and is not sent without being asked to', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open('/submit/kinds')
  const answer = await acting.form({ fields: FIELDS })
  assert.deepEqual(answer, { submitted: false, url: `${acting.site.url}/submit/kinds`, title: 'Kinds' })
  assert.deepEqual([await page.inputValue('#name'), await page.inputValue('#notes'), await page.inputValue('#size')], ['Ada', 'one\ntwo', 'm'])
  assert.deepEqual([await page.isChecked('#agree'), await page.isChecked('#news'), await page.isChecked('#blue')], [true, false, true])
  await acting.form({ fields: [{ ref: await acting.ref('textbox', 'Name'), value: 'Eve' }, { selector: '#size', value: 's' }], submit: false })
  assert.deepEqual([await page.inputValue('#name'), await page.inputValue('#size')], ['Eve', 's'])
  assert.deepEqual([acting.questions, acting.site.posts], [[], []])
})

test('an error about a field names the tab and the dialog that came before it', async (t) => {
  const acting = await startActing(t, { pace: 1 })
  const page = await acting.open('/submit/kinds')
  await opensAtKey(page, 'name')
  const fields = [{ selector: '#name', value: 'Ada' }, { selector: '#notes', value: 'x'.repeat(300) }]
  const failure = acting.formFails(409, 'page_changed', { fields, timeoutMs: 60_000 })
  const openedTabs = await acting.otherTabs(1)
  await waitFor('the second field', () => page.inputValue('#notes'))
  await page.evaluate(`location.href = '/'`)
  const { index, results, happened } = await failure
  assert.deepEqual([index, results], [1, undefined])
  assert.deepEqual(happened, { dialogs: [{ type: 'alert', message: 'Careful' }], openedTabs })
})

test('a form is sent once after the user allowed it', async (t) => {
  const acting = await startActing(t)
  for (const submit of [true, { selector: '#send' }]) {
    const posts = acting.site.posts.length
    await acting.open('/submit/kinds')
    const denied = acting.formFails(403, 'approval_denied', { fields: FIELDS, submit })
    await answerNext(acting, false)
    assert.deepEqual([(await denied).index, acting.site.posts.length], [undefined, posts])
    const allowed = acting.form({ fields: FIELDS, submit })
    await answerNext(acting, true)
    const { submitted, title, url } = await allowed
    assert.deepEqual([submitted, title, url], [true, 'Posted', `${acting.site.url}/posted`])
    assert.equal(acting.site.posts.length, posts + 1)
    assert.match(acting.site.posts.at(-1)?.body ?? '', submit === true ? /name="action"|action=send/ : /action=send/)
  }
  assert.equal(acting.site.posts[0]?.body, SENT)
  assert.equal(acting.questions.length, 4)
})

for (const [what, prepare] of [
  ['closes the tab', (_acting, page) => Promise.resolve(() => page.close())],
  [
    'quits the browser',
    async ({ engine, profileId }) => {
      const browser = await engine.context(profileId).browser()?.newBrowserCDPSession()
      assert.ok(browser)
      // The answer can be lost with the browser.
      return () => browser.send('Browser.close').catch(() => {})
    },
  ],
] as Array<[string, (acting: Acting, page: Page) => Promise<() => Promise<unknown>>]>) {
  test(`a user who says no to a form and then ${what} is still heard`, async (t) => {
    const acting = await startActing(t)
    const page = await acting.open('/submit/kinds')
    const end = await prepare(acting, page)
    const denied = acting.formFails(403, 'approval_denied', { fields: FIELDS, submit: true })
    // The engine has taken the no when this is over. The call still cleans up then.
    await answerNext(acting, false)
    await Promise.all([end(), denied])
    assert.deepEqual(acting.site.posts, [])
  })
}

test('Enter sends a form whose button is missing or can not be seen', async (t) => {
  const acting = await startActing(t)
  for (const [n, hide] of ['', `.insertAdjacentHTML('beforeend', '<button name="from" value="hidden" style="display:none"></button>')`].entries()) {
    const page = await acting.open('/submit')
    if (hide !== '') await page.evaluate(`document.getElementById('lonely')${hide}`)
    const call = acting.form({ fields: [{ selector: '#alone', value: 'b' }], submit: true })
    await answerNext(acting, true)
    assert.equal((await call).submitted, true)
    assert.equal(acting.site.posts[n]?.body, n === 0 ? 'alone=b' : 'alone=b&from=hidden')
  }
  const page = await acting.open('/submit')
  await page.evaluate(`document.getElementById('alone').type = 'checkbox'`)
  assert.match((await acting.formFails(400, 'bad_request', { fields: [{ selector: '#alone', value: true }], submit: true })).message, /no button/)
})

test('a button with a script of its own is asked about too', async (t) => {
  const acting = await startActing(t)
  await acting.open('/submit/kinds')
  const body = { fields: [{ selector: '#name', value: 'Ada' }], submit: { selector: '#scripted' } }
  const denied = acting.formFails(403, 'approval_denied', body)
  const question = await acting.question()
  assert.deepEqual(question.summary.submitter, { label: 'Scripted', name: '', value: '' })
  await acting.answer(question, false)
  await denied
  await sleep(100)
  assert.deepEqual(acting.site.posts, [])
  const allowed = acting.form(body)
  await answerNext(acting, true)
  // The page sent something, but not the form.
  assert.equal((await allowed).submitted, false)
  assert.deepEqual(acting.site.posts, [{ path: '/scripted', body: '' }])
  assert.equal(acting.questions.length, 2)
})

test('a form that the browser refuses to send was not sent', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open('/submit/kinds')
  const body = { fields: [{ selector: '#agree', value: true }], submit: true }
  const call = acting.form(body)
  await answerNext(acting, true)
  assert.equal((await call).submitted, false)
  await acting.engine.ok({ type: 'profiles.update', profileId: acting.profileId, askBeforeSubmit: false })
  assert.equal((await acting.form(body)).submitted, false)
  assert.deepEqual(acting.site.posts, [])
  // Without the setting nobody is asked.
  await page.fill('#name', 'Ada')
  assert.deepEqual([(await acting.form(body)).submitted, acting.site.posts.length, acting.questions.length], [true, 1, 1])
})

test('a call that does not fit the form is refused before anything is typed', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open('/submit/kinds')
  const name = { selector: '#name', value: 'Ada' }
  const cases: Array<[object[], RegExp]> = [
    [[name, { selector: '#name', value: 'a\nb' }], /line break/],
    [[name, { selector: '#file', value: 'x' }], /can not be filled in/],
    [[name, { selector: '#send', value: 'x' }], /can not be filled in/],
    [[name, { selector: '#day', value: '2026-01-01' }], /can not be filled in/],
    [[name, { selector: '#agree', value: 'yes' }], /true or false/],
    [[name, { selector: '#notes', value: true }], /must be a text/],
    [[name, { selector: '#red', value: false }], /can not be turned off/],
  ]
  for (const [fields, reason] of cases) {
    const { message, index, tabId } = await acting.formFails(400, 'bad_request', { fields, submit: false })
    assert.match(message, reason)
    assert.deepEqual([index, tabId], [1, acting.tabId])
    await nothingTyped(page)
  }
  await acting.formFails(404, 'element_not_found', { fields: [name, { selector: '#none', value: 'x' }] })
  const two = await acting.formFails(400, 'bad_request', { fields: [name, { selector: '#else', value: 'x' }], submit: true })
  assert.match(two.message, /not all in one form/)
  await nothingTyped(page)
  assert.deepEqual([acting.questions, acting.site.posts], [[], []])
  // Without sending they may be anywhere.
  assert.equal((await acting.form({ fields: [name, { selector: '#else', value: 'x' }] })).submitted, false)
  const other = await acting.formFails(400, 'bad_request', { fields: [{ selector: '#else', value: 'y' }], submit: { selector: '#send' } })
  assert.match(other.message, /another form/)
})
