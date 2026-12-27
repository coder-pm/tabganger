import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Acting } from '../helpers/acting.ts'
import { startActing } from '../helpers/acting.ts'
import type { Page } from '../helpers/user.ts'
import { waitFor } from '../helpers/wait.ts'
import { given } from '../site/server.ts'

const click = (selector: string): object => ({ type: 'click', selector })
const press = (key: string): object => ({ type: 'press', key })

type Making = (acting: Acting) => Promise<object>

const make = (action: object | Making, acting: Acting): Promise<object> | object => (typeof action === 'function' ? (action as Making)(acting) : action)

interface Case {
  what: string
  /** What the user has done in the page before. */
  before?: (page: Page) => Promise<unknown>
  action: object | Making
  /** The label of the button in the question. Null when there is none. */
  button: string | null
  /** The post after Allow. */
  post: { path: string; body: RegExp }
}

const posted = (body: RegExp): Case['post'] => ({ path: '/posted', body })

const ASKED: Case[] = [
  { what: 'a click on a submit button', action: click('#save'), button: 'Save', post: posted(/^title=Hello&ticket=h1&action=save$/) },
  { what: 'a click on a span inside of it', action: click('#part'), button: 'Save', post: posted(/action=save$/) },
  { what: 'a click on a label of it', action: click('#label'), button: 'Save', post: posted(/action=save$/) },
  { what: 'a click on a button of an unknown type', action: click('#unknown'), button: 'Unknown', post: posted(/action=unknown$/) },
  { what: 'a click on an image that sends', action: click('#image'), button: 'Picture', post: posted(/picture\.x=\d+&picture\.y=\d+$/) },
  { what: 'a click on a form whose middle is the button', action: click('#whole'), button: 'Whole', post: posted(/^action=whole$/) },
  {
    what: 'a click on a frame whose middle is the button',
    before: (page) => page.frames()[1]?.evaluate(`document.body.innerHTML = '<form method="post" action="/posted"><button name="from" value="all" style="position:fixed;inset:0;width:100%">All</button></form>'`) as Promise<unknown>,
    action: click('#frame'),
    button: 'All',
    post: posted(/^from=all$/),
  },
  {
    what: 'a click on a button in a frame',
    action: async (acting) => ({ type: 'click', ref: await acting.ref('button', 'Send frame') }),
    button: 'Send frame',
    post: posted(/^inside=in&from=frame$/),
  },
  { what: 'a click on what the page puts into a button of a shadow root', action: click('#slotted'), button: 'Send slotted', post: posted(/^deep=d&choice=one&from=shadow$/) },
  {
    what: 'a click on a button in a shadow root',
    before: (page) => page.evaluate(`document.getElementById('host').textContent = ''`),
    action: async (acting) => ({ type: 'click', ref: await acting.ref('button', 'Send shadow') }),
    button: 'Send shadow',
    post: posted(/^deep=d&choice=one&from=shadow$/),
  },
  { what: 'Enter in a text field', before: (page) => page.focus('#title'), action: press('Enter'), button: 'Save', post: posted(/action=save$/) },
  { what: 'NumpadEnter in a text field', before: (page) => page.focus('#title'), action: press('NumpadEnter'), button: 'Save', post: posted(/action=save$/) },
  { what: 'Enter in the only field of a form without a button', before: (page) => page.focus('#alone'), action: press('Enter'), button: null, post: posted(/^alone=a$/) },
  { what: 'Enter on a check box', before: (page) => page.focus('#agree'), action: press('Enter'), button: 'Save', post: posted(/action=save$/) },
  { what: 'Enter on a submit button', before: (page) => page.focus('#delete'), action: press('Enter'), button: 'Delete account', post: { path: '/deleted', body: /action=delete$/ } },
  { what: 'Space on a submit button', before: (page) => page.focus('#delete'), action: press('Space'), button: 'Delete account', post: { path: '/deleted', body: /action=delete$/ } },
  { what: 'Enter in a field without a form', before: (page) => page.focus('#search'), action: press('Enter'), button: null, post: { path: '/searched', body: /^words$/ } },
  { what: 'Enter in a text area', before: (page) => page.focus('#chat'), action: press('Enter'), button: null, post: { path: '/searched', body: /^hi$/ } },
  { what: 'Enter with the focus in a frame', before: (page) => page.frameLocator('#frame').locator('#inside').focus(), action: press('Enter'), button: 'Send frame', post: posted(/^inside=in&from=frame$/) },
  { what: 'Enter with the focus in a shadow root', before: (page) => page.locator('#deep').focus(), action: press('Enter'), button: 'Send slotted', post: posted(/^deep=d&choice=one&from=shadow$/) },
]

test('the user is asked before a click or a key that sends', async (t) => {
  const acting = await startActing(t)
  for (const { what, before, action, button, post } of ASKED) {
    await t.test(what, async () => {
      const [asked, posts] = [acting.questions.length, acting.site.posts.length]
      const page = await acting.open('/submit')
      await before?.(page)
      const one = await make(action, acting)
      const denied = acting.fails(403, 'approval_denied', [one, click('#agree')])
      const question = await acting.question(asked)
      const submitter = question.summary.submitter as { label: string } | null
      assert.equal(submitter && submitter.label, button)
      assert.equal(acting.site.posts.length, posts)
      // It was asked before the page got the click or the key. The guard would ask after it.
      assert.deepEqual(await Promise.all(page.frames().map((frame) => frame.evaluate('document.documentElement.className'))), ['', ''])
      await acting.answer(question, false)
      assert.deepEqual([(await denied).index, (await denied).results], [0, []])
      assert.equal(await page.isChecked('#agree'), false)

      const allowed = acting.act([one])
      await acting.answer(await acting.question(asked + 1), true)
      const { results } = await allowed
      // A page that sends by its own script does not send a form.
      assert.equal(results[0]?.submitted, post.path === '/searched' ? undefined : true)
      await waitFor('the post', () => acting.site.posts.length > posts)
      const sent = acting.site.posts.slice(posts)
      assert.deepEqual(sent.map(({ path }) => path), [post.path])
      assert.match(sent[0]?.body ?? '', post.body)
      assert.equal(acting.questions.length, asked + 2)
    })
  }
})

test('Enter asks with the button of the form that is outside of it', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open(given('<form id="f" method="post" action="/posted"><input id="t" name="t" value="1"></form><button form="f" name="act" value="save">Outside</button>'))
  await page.focus('#t')
  const call = acting.act([press('Enter')])
  const question = await acting.question()
  assert.equal((question.summary.submitter as { label: string } | null)?.label, 'Outside')
  await acting.answer(question, true)
  assert.equal((await call).results[0]?.submitted, true)
  assert.deepEqual([acting.site.posts.map(({ body }) => body), acting.questions.length], [['t=1&act=save'], 1])
})

test('Enter asks without a button when the first one of the form is disabled', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open(given('<form method="post" action="/posted"><input id="t" name="t" value="1"><button name="act" value="a" disabled>First</button><button name="act" value="b">Second</button></form>'))
  await page.focus('#t')
  const denied = acting.fails(403, 'approval_denied', [press('Enter')])
  const question = await acting.question()
  assert.equal(question.summary.submitter, null)
  await acting.answer(question, false)
  await denied
})

test('nobody is asked about what sends nothing', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open('/submit')
  // With a text on the page a script could send it, so these presses would ask.
  await page.fill('#chat', '')
  await page.focus('#plain')
  await acting.act([press('Enter'), press('Space')])
  await acting.act([
    click('#link'),
    click('#plain'),
    click('#agree'),
    click('#title'),
    press('Tab'),
    { type: 'type', selector: '#title', text: 'two words' },
    { type: 'type', selector: '#chat', text: 'one\ntwo' },
    press('a'),
  ])
  assert.equal(await page.inputValue('#title'), 'two words')
  assert.deepEqual([acting.questions, acting.site.posts], [[], []])
})

test('a form that closes its dialog passes without a question and without a post', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open('/submit')
  // With a text on the page the user is asked, because a script could send it when the dialog closes.
  await page.fill('#chat', '')
  const isOpen = (): Promise<boolean> => page.evaluate<boolean>(`document.getElementById('dialog').open`)
  for (const [selector, action] of [['#answer', press('Enter')], ['#answer', click('#close')]] as const) {
    await page.evaluate(`document.getElementById('dialog').showModal()`)
    await page.focus(selector)
    assert.equal(await isOpen(), true)
    await acting.act([action])
    assert.equal(await isOpen(), false)
  }
  assert.deepEqual([acting.questions, acting.site.posts], [[], []])
})

test('with the setting off nobody is asked and the page has no guard', async (t) => {
  const acting = await startActing(t)
  await acting.engine.ok({ type: 'profiles.update', profileId: acting.profileId, askBeforeSubmit: false })
  for (const actions of [[click('#save')], [click('#title'), press('Enter')], [{ type: 'select', selector: '#sort', value: 'b' }]]) {
    const posts = acting.site.posts.length
    await acting.open('type' in (actions[0] as object) && 'value' in (actions[0] as object) ? '/submit/scripts' : '/submit')
    assert.equal((await acting.act(actions)).title, 'Posted')
    assert.equal(acting.site.posts.length, posts + 1)
  }
  assert.deepEqual(acting.questions, [])
  // A change counts from the next call on.
  await acting.engine.ok({ type: 'profiles.update', profileId: acting.profileId, askBeforeSubmit: true })
  await acting.open('/submit')
  const denied = acting.fails(403, 'approval_denied', [click('#save')])
  await acting.answer(await acting.question(), false)
  await denied
})
