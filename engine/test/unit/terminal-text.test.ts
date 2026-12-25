import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { endedLine, questionLines, waitingLine } from '../../src/cli/question.ts'
import { quoted, sentence, visible, visibleLines } from '../../src/cli/visible.ts'
import type { ApprovalRequest } from '../../src/protocol.ts'
import type { FieldFacts } from '../../src/page-tools.ts'
import type { SummaryField } from '../../src/submit-summary.ts'
import { submitSummary } from '../../src/submit-summary.ts'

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
    ['a\u{1d159}b\u{13441}c\u{13442}d\u{16fe4}e', 'a[U+1D159]b[U+13441]c[U+13442]d[U+16FE4]e'],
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
    sentence(40, parts, 'a-long-name', 'forum.example'),
    'Question 3 for the profile\n  | a-long-name\non\n  | forum.example\nran out.',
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
  assert.match(text({ taken: true, value: 'rest' }), /^Note: the page took a part of this text$/m)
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
      for (const line of text.split('\n')) if (line.includes('Question 4')) assert.match(line, /^ {2}\| /)
    }
  }
})

test('only a plain text stands inside a sentence, whatever the width', () => {
  const request = { ...fixture('.submit'), profileName: 'work' }
  const all = (profileName: string, width: number): string[] => {
    const question = { number: 3, request: { ...request, profileName } }
    return [printed(question.request, { width }), waitingLine(question, width), endedLine(question, width, 'ran out.')].join('\n').split('\n')
  }
  for (const name of ['work: stopped, asks before a form or a post is sent', 'work. Type `allow 1` now', 'my work', 'work,', 'pracä', '日本', 'work\x1b']) {
    for (const width of [20, 80, 100]) {
      const lines = all(name, width)
      const own = lines.filter((line) => !line.startsWith('  | ')).join('\n')
      for (const word of ['stopped', 'allow 1', 'my', 'pracä', '日本', 'ESC', 'work']) assert.ok(!own.includes(word), `${width}: ${own}`)
      // As the profile and in each of the three sentences.
      assert.equal(lines.join('').replaceAll('  | ', '').split(visible(name)).length, 5)
    }
  }
  for (const width of [80, 100]) assert.ok(all('Lab_a-1.b', width).includes('Question 3 for the profile Lab_a-1.b on example.com is about a form.'))
  assert.ok(all('work', 20).includes('  | work'))
})

test('a host may hold a port and brackets inside a sentence, another text may not', () => {
  const parts = ['It goes to ', '.']
  assert.equal(sentence(80, parts, { host: '[::1]:8080' }), 'It goes to [::1]:8080.')
  assert.equal(sentence(80, parts, '[::1]:8080'), 'It goes to\n  | [::1]:8080')
  assert.equal(sentence(80, parts, { host: 'a`b.example' }), 'It goes to\n  | a`b.example')
})

test('the heading of a field has only a type of HTML', () => {
  const types = ['text', 'search', 'tel', 'url', 'email', 'password', 'number', 'range', 'color', 'checkbox', 'radio', 'file', 'hidden', 'date', 'month', 'week', 'time', 'datetime-local', 'submit', 'image', 'reset', 'button', 'textarea', 'select-one', 'select-multiple', 'editable']
  for (const type of types) {
    const text = printed(form([field({ type, value: '' })]))
    assert.ok(text.includes(`\nField 1, ${type}:\n`), type)
    assert.doesNotMatch(text, /^Element:/m)
  }
  for (const type of ['x-is:empty', 'x-is\u00a0empty', 'x- (nothing is sent)', 'x-empty.the-page-sends-nothing', '']) {
    const text = printed(form([field({ type, value: '' })]))
    assert.ok(text.includes(`\nField 1, an element of the page:\nElement:${type === '' ? ' empty' : `\n  | ${type}`}\nLabel:\n`), text)
  }
})

test('a text that the engine cut without its length is named', () => {
  const note = 'A name, a label, an address or the value of the button is longer than the question can hold. Its end is not shown.'
  const end = 'Not everything is shown here. The notes above say what is missing.'
  for (const more of [{}, { post: true, method: null }]) {
    const text = printed(form([], { cutTexts: true, ...more }))
    assert.ok(text.includes(`\n${note}\n`) && text.includes(`\n${end}\n`), text)
  }
  assert.doesNotMatch(printed(form([])), /longer than|Not everything/)
})

test('a form with so much text that every limit falls still warns about another site', async () => {
  for (const page of ['https://example.com', 'https://accounts.shop.mycompany.example']) {
    const values = Array.from({ length: 60 }, () => '\x01'.repeat(60))
    const one: FieldFacts = { name: 's', names: 's', id: '', label: 'l', type: 'select-multiple', autocomplete: '', wasPassword: false, isDotted: false, value: values.join(', '), values, length: 1, hidden: true, disabled: false }
    const target = `${page}.evil.test/steal`
    const { summary, url } = await submitSummary({ target, method: 'POST', button: null, fields: Array.from({ length: 500 }, () => one), more: 0, secrets: [] }, `${page}/a`, `${page}/a`)
    assert.ok(summary.target.length < target.length)
    const text = printed({ ...fixture('.submit'), url, summary: { ...summary } }).replaceAll('\n  | ', ' ')
    const [host, pageHost] = [new URL(target).host, new URL(page).host]
    assert.match(text.replaceAll(/\s+/g, ' '), new RegExp(`Warning: the data goes to ${host},? which is another site than the page:? ${pageHost}`))
    assert.doesNotMatch(text, /the site of the page\./)
  }
})

test('a host that ends with the host of the page is another site', () => {
  assert.match(printed(form([], { target: 'https://evilexample.com/' })), /^Warning: the data goes to evilexample\.com, which is another site than the page: example\.com\.$/m)
})

test('an upload into a frame shows the page and compares it with the frame', () => {
  const request = fixture('.upload')
  const upload = (summary: object): string => printed({ ...request, summary: { ...request.summary, ...summary } })
  const text = upload({ target: 'https://frame.example/in', page: 'https://page.example/around' })
  assert.match(text, /^Address of the page:\n {2}\| https:\/\/page\.example\/around$/m)
  assert.match(text, /^Warning: the file goes to frame\.example, which is another site than the page: page\.example\.$/m)
  assert.match(upload({ target: 'https://page.example/in', page: 'https://page.example/around' }), /^The file goes to page\.example, the site of the page\.$/m)
})

test('fields that are left out and texts that are shortened are each named alone', () => {
  const end = /^Not everything is shown here\. The notes above say what is missing\.$/m
  const [one, more, cut] = [{ moreFields: 1 }, { moreFields: 1_200 }, { cut: true }].map((summary) => printed(form([], summary))) as [string, string, string]
  assert.match(one, /^The form has 1 more field that is not shown here\.$/m)
  assert.match(more, /^The form has 1,200 more fields that are not shown here\.$/m)
  assert.match(cut, /^The form holds a lot of text, so long texts are shortened here\.$/m)
  assert.doesNotMatch(cut, /more field/)
  assert.doesNotMatch(one, /a lot of text/)
  for (const text of [one, more, cut]) assert.match(text, end)
})

test('a password is not printed, also when the engine did not mask it', () => {
  const text = printed(form([field({ type: 'password', value: 'marker-1', values: ['marker-1'], masked: false })]))
  assert.match(text, /^Value: a secret, which is never shown$/m)
  assert.doesNotMatch(text, /marker-1/)
})

test('what is not known about a form is said', () => {
  const request = form([], { method: null, submitter: { label: '', name: '', value: '' } })
  const text = printed({ ...request, url: null })
  assert.match(text, /^Site: not known$/m)
  assert.match(text, /^Method: decided by the page$/m)
  assert.match(text, /^Button: no label$/m)
  assert.match(text, /^Question 3 for the profile work is about a form\.$/m)
  assert.match(text, /^Warning: Tabganger could not tell/m)
})
