import assert from 'node:assert/strict'
import { test } from 'node:test'
import { startActing } from '../helpers/acting.ts'
import { waitFor } from '../helpers/wait.ts'

const click = (selector: string): object => ({ type: 'click', selector })
const TEXT = 'A text of the agent'

/**
 * What is pressed, whether the user is asked and whether the press sends the text. A press that asks and
 * sends nothing is a wrong question. One that sends and does not ask is a missed post.
 */
type Row = [what: string, asks: boolean, sends: boolean, action?: object]

/** By page: what opens the place to write in and the presses that an agent could make after typing. */
const PAGES: Record<string, { open?: object[]; rows: Row[] }> = {
  forum: {
    rows: [
      ['#text', false, false],
      ['#bold', true, false],
      ['#italic', true, false],
      ['#insert', true, false],
      ['#post', true, true],
      ['#other', false, false],
    ],
  },
  markdown: {
    rows: [
      ['#text', false, false],
      ['#write', false, false],
      ['#preview', false, false],
      ['#bold', false, false],
      ['#quote', false, false],
      ['#plain-preview', true, false],
      ['#post', true, true],
    ],
  },
  chat: {
    rows: [
      ['#text', false, false],
      ['#emoji', false, false],
      ['#bold', false, false],
      ['#attach', true, false],
      ['#post', true, true],
    ],
  },
  comment: {
    open: [click('#open')],
    rows: [
      ['#text', false, false],
      ['#cancel', true, false],
      ['#post', true, true],
      ['#like', true, false],
    ],
  },
  dialog: {
    open: [click('#open')],
    rows: [
      ['#subject', false, false],
      ['#notify', false, false],
      ['#audience', false, false, { type: 'select', selector: '#audience', value: 'Friends' }],
      ['#close', true, false],
      ['#post', true, true],
    ],
  },
  topic: {
    rows: [
      ['#subject', false, false],
      ['#category', false, false],
      ['#option', false, false],
      ['#post', true, true],
    ],
  },
  classic: {
    rows: [
      ['#text', false, false],
      ['#bold', false, false],
      ['#preview', true, false],
      ['#post', true, true],
    ],
  },
  request: {
    rows: [
      ['#text', false, false],
      ['#clear', true, false],
      ['#post', true, true],
      ['#named', true, true],
      ['#real', true, true],
    ],
  },
  div: {
    rows: [
      ['#text', false, false],
      ['#post', true, true],
      ['#words', true, false],
    ],
  },
  split: {
    rows: [
      ['#text', false, false],
      ['#post', true, true],
      ['#more', false, false],
      ['#item', true, true],
      ['#toggle', false, false],
    ],
  },
  link: {
    rows: [
      ['#text', false, false],
      ['#post', true, true],
      ['#script', true, true],
      ['#away', false, false],
      ['#button', true, false],
    ],
  },
}

/** The questions that nobody needs and that the rule accepts, because it looks at no word of a control. */
const ACCEPTED = [
  'forum #bold',
  'forum #italic',
  'forum #insert',
  'markdown #plain-preview',
  'chat #attach',
  'comment #cancel',
  'comment #like',
  'dialog #close',
  'classic #preview',
  'request #clear',
  'div #words',
  'link #button',
]

/** A script sends the form with another button than the pressed one. The question about the form shows that button. */
const ASKED_TWICE = ['request #named']

test('every accepted question names a row of the table', () => {
  const names = Object.entries(PAGES).flatMap(([name, { rows }]) => rows.map(([what]) => `${name} ${what}`))
  assert.deepEqual([...ACCEPTED, ...ASKED_TWICE].filter((row) => !names.includes(row)), [])
})

for (const [name, { open = [], rows }] of Object.entries(PAGES)) {
  test(`the user is asked at each press of the page "${name}" that sends the text and at no more others than known`, async (t) => {
    const acting = await startActing(t)
    const [wrong, missed]: [string[], string[]] = [[], []]
    for (const [what, asks, sends, action = click(what)] of rows) {
      await t.test(`${name} ${what}`, async () => {
        const [asked, posts] = [acting.questions.length, acting.site.posts.length]
        await acting.openNext(`/composers/${name}`)
        await acting.act([...open, { type: 'type', selector: '#text', text: TEXT }])
        assert.equal(acting.questions.length, asked, 'a question before the press')
        let isOver = false
        const call = acting.agent.call('POST', `/tabs/${acting.tabId}/actions`, { body: { actions: [action] } }).finally(() => (isOver = true))
        await waitFor('a question or the end', () => isOver || acting.questions.length > asked)
        const question = acting.questions[asked]
        if (question && !sends) wrong.push(`${name} ${what}`)
        if (!question && sends) missed.push(`${name} ${what}`)
        assert.equal(question !== undefined, asks)
        if (question) {
          assert.ok(JSON.stringify(question.summary.fields).includes(TEXT))
          assert.equal(acting.site.posts.length, posts)
          await acting.answer(question, true)
        }
        const isAskedTwice = ASKED_TWICE.includes(`${name} ${what}`)
        if (isAskedTwice) {
          const second = await acting.question(asked + 1)
          assert.deepEqual(second.summary.submitter, { label: 'Real', name: 'action', value: 'real' })
          assert.equal(acting.site.posts.length, posts)
          await acting.answer(second, true)
        }
        const answer = await call
        assert.equal(answer.status, 200, JSON.stringify(answer.body))
        // One answer is enough, also for the form that a script sends without a button of its own choice.
        assert.equal(acting.questions.length, asked + (question ? 1 : 0) + (isAskedTwice ? 1 : 0))
        if (sends) await waitFor('the post', () => acting.site.posts.length > posts)
        assert.equal(acting.site.posts.length, posts + (sends ? 1 : 0))
        if (sends) assert.ok(decodeURIComponent(acting.site.posts.at(-1)?.body ?? '').replaceAll('+', ' ').includes(TEXT))
      })
    }
    t.diagnostic(`wrong questions: ${wrong.length}, missed posts: ${missed.length}`)
    assert.deepEqual([wrong, missed], [ACCEPTED.filter((row) => row.startsWith(`${name} `)), []])
  })
}
