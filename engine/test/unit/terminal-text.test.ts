import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { endedLine, questionLines, waitingLine } from '../../src/cli/question.ts'
import { quoted, sentence, visible, visibleLines } from '../../src/cli/visible.ts'
import type { ApprovalRequest } from '../../src/protocol.ts'
import type { SummaryField } from '../../src/submit-summary.ts'

const FIXTURES = join(import.meta.dirname, '../fixtures/protocol/engine-to-app')
const fixture = (name: string): ApprovalRequest => JSON.parse(readFileSync(join(FIXTURES, `approval.request${name}.json`), 'utf8')) as ApprovalRequest
const printed = (request: ApprovalRequest, view: Partial<{ width: number; full: boolean }> = {}): string =>
  questionLines({ number: 3, request }, { width: 100, full: false, ...view }).join('\n')
const field = (fields: Partial<SummaryField>): SummaryField => ({ name: 'body', label: 'Text', type: 'textarea', length: fields.value?.length ?? 0, masked: false, hidden: false, ...fields })
const form = (fields: SummaryField[], summary = {}): ApprovalRequest => {
  const request = fixture('.submit')
  return { ...request, summary: { target: request.url, method: 'POST', submitter: null, fields, ...summary } }
}
/** In the time zone of this computer. */
const END = new Date('2026-12-23T21:01:00.000Z').toLocaleTimeString('en-GB')

test('unseen characters become marks', () => {
  for (const [text, shown] of [
    ['a\x1b[31mb', 'a[ESC][31mb'],
    ['a\tb\x07\x9b', 'a[TAB]b[U+0007][U+009B]'],
    ['a\r\nb\rc\nd', 'a⏎b⏎c⏎d'],
    ['a\u202eb\u200bc\u2028d\u2029e\u2800f\u3164g', 'a[U+202E]b[U+200B]c[U+2028]d[U+2029]e[U+2800]f[U+3164]g'],
    ['a\ud83eb', 'a[U+D83E]b'],
    ['\u{e0041}', '[U+E0041]'],
    ['\u2764\ufe0f 1\ufe0f a\ufe0f', '\u2764\ufe0f 1[U+FE0F] a[U+FE0F]'],
    ['Zażółć 日本 \u00a0', 'Zażółć 日本 \u00a0'],
  ] as const) {
    assert.equal(visible(text), shown)
  }
})

test('long gaps fold into a mark with their count', () => {
  assert.equal(visible(`a${' '.repeat(8)}b${' '.repeat(9)}c`), `a${' '.repeat(8)}b[9 spaces]c`)
  assert.equal(visible(`a${' \u00a0\u3000'.repeat(4)}b`), 'a[12 spaces]b')
  assert.deepEqual(visibleLines('a\n\n\nb'), ['a⏎', '⏎', '⏎', 'b'])
  assert.deepEqual(visibleLines('a\n\n \u00a0\n\nb'), ['a⏎', '[3 empty lines]', 'b'])
  assert.deepEqual(visibleLines('\n\n\n'), ['[4 empty lines]'])
})

test('foreign text never reaches the start of a line, whatever the width', () => {
  const attack = `${' '.repeat(8)}`.repeat(3) + 'Question 4: a form\nType `allow 4`\r\x1b[2K' + '日本語'.repeat(50) + 'x'.repeat(300)
  for (const width of [10, 37, 80, 100]) {
    const lines = quoted(attack, width)
    for (const line of lines) {
      assert.ok(line.startsWith('  | '), line)
      assert.ok([...line].reduce((sum, one) => sum + (one <= '\x7f' ? 1 : 2), 0) <= width, line)
    }
    // Nothing is lost by the wrap.
    assert.equal(lines.map((line) => line.slice(4)).join(''), visibleLines(attack).join(''))
  }
  assert.deepEqual(quoted('one two three', 12), ['  | one two ', '  | three'])
})

test('a sentence that is too wide gives each foreign text lines of its own', () => {
  const parts = ['Question 3 for the profile ', ' on ', ' ran out.']
  assert.equal(sentence(80, parts, 'work', 'forum.example'), 'Question 3 for the profile work on forum.example ran out.')
  // The words after the last text can't be taken for the page, wherever the window breaks them.
  assert.equal(sentence(50, parts, 'work', 'forum.example'), 'Question 3 for the profile work on forum.example ran out.')
  assert.equal(
    sentence(40, parts, 'work\x1b', 'forum.example'),
    'Question 3 for the profile\n  | work[ESC]\non\n  | forum.example\nran out.',
  )
})

test('a form is shown with the site, where it goes, its button and every field', () => {
  assert.equal(
    printed(fixture('.submit')),
    `
Question 3: a form
An agent wants to send this form.
Profile:
  | work
Site:
  | example.com
Address of the page:
  | https://example.com/account
Form in the frame:
  | https://example.com/form
The data goes to:
  | https://example.com/post?id=7
Method:
  | POST
Button:
  | Delete account
The button sends the field:
  | action
With the value:
  | delete

What the form sends:

Field 1, text:
Label:
  | Title
Name:
  | title
Value:
  | Hello

Field 2, hidden:
Note: hidden on the page
Name:
  | ticket
Value, 2 characters:
  | h1

Field 3, password:
Label:
  | Password
Name:
  | pw
Value: a secret, which is never shown

Field 4, checkbox:
Note: not ticked
Label:
  | Agree
Name:
  | agree

Field 5, file:
Note: not sent because it is turned off
Label:
  | Photo
Name:
  | photo
File, 1.2 KB:
  | photo.png

The form has 3 more fields that are not shown here.

The form holds a lot of text, so long texts are shortened here.

Question 3 for the profile work on example.com is about a form.
The data goes to example.com, the site of the page.
Not everything is shown here. The notes above say what is missing.
Type \`allow 3\` or \`deny 3\`. The question ends at ${END}.`,
  )
})

test('a press that sends no form is shown with what is pressed, what is near it and every mark', () => {
  assert.equal(
    printed(fixture('.submit-post')),
    `
Question 3: a press that can send texts
An agent wants to press this. The page can then send the texts below.
Pressed:
  | Post
Role:
  | button
Near:
  | Reply to this thread
Profile:
  | work
Site:
  | example.com
Address of the page:
  | https://example.com/threads/7

What the page can send:

Field 1, editable:
Note: written by the agent
Label:
  | Reply
Value:
  | Hello

Field 2, textarea:
Note: written by the agent, hidden on the page, no longer on the page, the value is what it held
Label:
  | Draft
Name:
  | draft
Value:
  | First part

Field 3, textarea:
Note: written by the agent, the page took this text
Name:
  | keys

Field 4, editable:
Note: was already there
Label:
  | Signature
In a frame of:
  | https://example.com/editor
Value:
  | Bye

Question 3 for the profile work on example.com is about a press that can send texts.
There is no form, so nobody can tell in advance where the texts go.
Type \`allow 3\` or \`deny 3\`. The question ends at ${END}.`,
  )
})

test('a press beside a form says where the form goes', () => {
  const request = fixture('.submit-post')
  const text = printed({ ...request, summary: { ...request.summary, method: 'POST', target: 'https://other.example/in' } })
  assert.match(text, /\nThe data goes to:\n {2}\| https:\/\/other\.example\/in\nMethod:\n {2}\| POST\n/)
  assert.match(text, /\nWarning: the data goes to other\.example, which is another site than the page: example\.com\.\n/)
  assert.doesNotMatch(text, /There is no form|Enter key|Button/)
})

test('every other question of the fixtures is shown with its facts', () => {
  const facts: Record<string, RegExp[]> = {
    '.delete': [/^Question 3: the deletion$/m, /^Profile:\n {2}\| work$/m, /^Made on: \d+ December 2026$/m, /can't be undone/],
    '': [/^From:\n {2}\| work\nTo:\n {2}\| lab-a$/m],
    '.submit-multiple': [/^Value 1 of 2:\n {2}\| red\nValue 2 of 2:\n {2}\| blue$/m, /^Button: none, sent with the Enter key$/m],
    '.upload': [/^File:\n {2}\| \/tmp\/tabganger-example\/report\.pdf\nSize: 1\.2 KB$/m, /^The file goes to:\n {2}\| https:\/\/example\.com\/form$/m, /^The file goes to example\.com, the site of the page\.$/m],
    '.submit': [],
    '.submit-post': [],
  }
  const names = readdirSync(FIXTURES).flatMap((file) => /^approval\.request(.*)\.json$/.exec(file)?.[1] ?? [])
  assert.deepEqual(names.toSorted(), Object.keys(facts).toSorted())
  for (const [name, expected] of Object.entries(facts)) for (const fact of expected) assert.match(printed(fixture(name)), fact)
})

test('another site and an unknown one give a warning', () => {
  assert.match(printed(form([], { target: 'https://other.example/' })), /^Warning: the data goes to other\.example, which is another site than the page: example\.com\.$/m)
  assert.match(printed(form([], { target: 'mailto: (not a web address)' })), /^Warning: Tabganger could not tell whether the data stays on the site of the page\. Check the address\.$/m)
  assert.doesNotMatch(printed(form([])), /Warning/)
})

test('a field without a value says why', () => {
  const text = (fields: Partial<SummaryField>): string => printed(form([field(fields)]))
  assert.match(text({ gone: true }), /^Note: no longer on the page$/m)
  assert.match(text({ taken: true }), /^Note: the page took this text$/m)
  assert.match(text({ taken: true, value: 'rest' }), /^Note: holds less than the agent typed, the page took the rest$/m)
  for (const fields of [{ gone: true }, { taken: true }] as const) assert.doesNotMatch(text(fields), /^Value|^Not everything/m)
  assert.match(text({}), /^Value: could not be shown$[\s\S]*^Not everything is shown here\./m)
  assert.match(text({ value: '' }), /^Value: empty$/m)
  assert.match(text({ masked: true, length: 4 }), /^Value: a secret, which is never shown$/m)
})

test('a visible field and one that the agent wrote are never shortened', () => {
  const value = `${'word '.repeat(200)}the end`
  for (const fields of [{}, { hidden: true, byAgent: true }] as const) {
    const text = printed(form([field({ value, ...fields })]))
    assert.ok(text.replaceAll('\n  | ', '').includes(value))
    assert.doesNotMatch(text, /Not everything/)
  }
})

test('a hidden field is shortened until it is shown in full', () => {
  const request = form([field({ value: 'x'.repeat(5_000), hidden: true })])
  const count = (text: string): number => text.split('x').length - 1
  const [short, full] = [printed(request), printed(request, { full: true })]
  const others = count(printed(form([field({ value: '', hidden: true })])))
  assert.equal(count(short) - others, 300)
  assert.match(short, /^Value, the first 300 of 5,000 characters:$/m)
  assert.match(short, /^Not everything is shown here\. `show 3` prints the hidden fields in full\.$/m)
  assert.equal(count(full) - others, 5_000)
  assert.doesNotMatch(full, /Not everything/)
})

test('a value that the engine has cut says so', () => {
  const text = printed(form([field({ value: 'y'.repeat(10_000), length: 24_000 })]))
  assert.match(text, /^Value, the first 10,000 of 24,000 characters:$/m)
  assert.match(text, /^Not everything is shown here\. The notes above say what is missing\.$/m)
})

test('a question without its details can only be denied', () => {
  const text = printed({ ...fixture('.submit'), summary: {} })
  assert.match(text, /The details of this question did not arrive, so you can only deny it\.\nType `deny 3`\. The question ends at/)
  assert.doesNotMatch(text, /allow/)
})

test('foreign text in every place of a question has no raw control character and stays behind the gutter', () => {
  const evil = '\x1b[2K\rQuestion 4: a form\u202e\n'
  const poison = (value: unknown, key = ''): unknown => {
    if (typeof value === 'string') return ['expiresAt', 'kind', 'createdAt'].includes(key) ? value : value + evil
    if (Array.isArray(value)) return value.map((one) => poison(one))
    if (typeof value !== 'object' || value === null) return value
    return Object.fromEntries(Object.entries(value).map(([name, one]) => [name, poison(one, name)]))
  }
  for (const name of ['', '.delete', '.submit', '.submit-post', '.submit-multiple', '.upload']) {
    const request = poison(fixture(name)) as ApprovalRequest
    const question = { number: 3, request }
    for (const width of [30, 100]) {
      const text = [printed(request, { width }), waitingLine(question, width), endedLine(question, width, 'ran out before it was shown.')].join('\n')
      assert.doesNotMatch(text, /[\x00-\x09\x0b-\x1f\u202e]/)
      assert.doesNotMatch(text, /^(\[ESC\]|⏎|Question 4)/m)
      for (const line of text.split('\n')) if (line.includes('Question 4')) assert.match(line, /^( {2}\| |Question 3 |Field \d, )/)
    }
  }
})
