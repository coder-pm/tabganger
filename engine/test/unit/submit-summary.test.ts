import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { FieldFacts, SubmitFacts } from '../../src/page-tools.ts'
import type { SubmitSummary } from '../../src/submit-summary.ts'
import { submitSummary } from '../../src/submit-summary.ts'

const PAGE = 'https://example.com/page'

const field = (parts: Partial<FieldFacts>): FieldFacts => ({
  name: 'n',
  names: parts.name ?? 'n',
  id: '',
  label: '',
  type: 'text',
  autocomplete: '',
  wasPassword: false,
  isDotted: false,
  value: '',
  length: 0,
  hidden: false,
  disabled: false,
  ...parts,
})
const facts = (fields: FieldFacts[], parts: Partial<SubmitFacts> = {}): SubmitFacts => ({ target: 'https://example.com/post', method: 'POST', button: null, fields, more: 0, secrets: [], ...parts })

test('the value of a masked field is in no other part of the summary', async () => {
  const secret = 'Zq9 ü+(1)'
  const { summary } = await submitSummary(
    facts(
      [
        field({ type: 'password', name: 'login', label: `Password ${secret}`, value: secret, length: 9 }),
        field({ name: `x-${secret}`, label: `Repeat ${secret}`, value: `a\n${secret}\nb`, length: 13 }),
        field({ name: 'copy', value: secret, length: 9 }),
        field({ name: 'list', type: 'select-multiple', value: `${secret}, b`, values: [secret, 'b'] }),
        field({ name: 'file', type: 'file', value: `${secret}.txt`, files: [{ name: `${secret}.txt`, size: 1 }] }),
        field({ name: 'csrf_token', type: 'hidden', value: 'hidden-marker', length: 13 }),
      ],
      {
        target: `https://example.com/${encodeURIComponent(secret)}?raw=${secret}&form=${new URLSearchParams({ q: secret }).toString()}&lower=%5aq9%20%c3%bc%2b(1)#hidden-marker`,
        button: { label: `Save ${secret}`, name: `b ${secret}`, value: `v ${secret}` },
      },
    ),
    PAGE,
    `https://example.com/frame/${encodeURIComponent(secret)}`,
  )
  const text = JSON.stringify(summary)
  for (const trace of ['Zq9', 'q9', '%C3', '%c3', 'hidden-marker']) assert.ok(!text.includes(trace), `${trace} in ${text}`)
  assert.equal(summary.target, 'https://example.com/?raw=&form=q=&lower=#')
  assert.deepEqual(summary.submitter, { label: 'Save', name: 'b', value: 'v ' })
  const [login, repeat, copy, , , hidden] = summary.fields
  assert.deepEqual([login?.masked, login?.label, login?.length], [true, 'Password', 9])
  assert.deepEqual([repeat?.masked, repeat?.label, repeat?.value], [false, 'Repeat', 'a\n\nb'])
  assert.deepEqual([copy?.masked, copy?.length, hidden?.masked, hidden?.length], [true, 9, true, 13])
})

test('the value of a masked field is not in the address of the question', async () => {
  const { url } = await submitSummary(facts([field({ type: 'password', value: 'hidden-marker' })]), 'https://example.com/reset/hidden-marker/now?q=1', PAGE)
  assert.equal(url, 'https://example.com/reset//now')
})

test('a short secret leaves the host and longer words alone', async () => {
  const { summary: { target, fields } } = await submitSummary(
    facts([field({ name: 'cvv', value: '12' }), field({ label: 'Code (12)', value: '2012' }), field({ value: '12' })], { target: 'https://12.example.com/2012?c=12&d=%31%32&e=%3112' }),
    PAGE,
    PAGE,
  )
  assert.equal(target, 'https://12.example.com/2012?c=&d=&e=%3112')
  assert.deepEqual(fields.map(({ masked, label, value }) => [masked, label, value]), [[true, '', undefined], [false, 'Code ()', '2012'], [true, '', undefined]])
})

test('a secret at the place of a cut leaves no half of it', async () => {
  const secret = 'secret-marker-0123456789'
  const { summary: { fields } } = await submitSummary(
    facts([field({ type: 'password', value: secret }), field({ label: 'l'.repeat(190) + secret, value: 'v'.repeat(9_990) + secret })]),
    PAGE,
    PAGE,
  )
  assert.deepEqual([fields[1]?.label, fields[1]?.value], ['l'.repeat(190), 'v'.repeat(9_990)])
})

test('every text has a limit', async () => {
  const long = 'x'.repeat(100_000)
  const all = facts(Array.from({ length: 500 }, () => field({ name: long, label: long, type: `x-${long}`, value: long })), {
    target: `https://example.com/${long}`,
    button: { label: long, name: long, value: long },
  })
  const { summary } = await submitSummary(all, `data:text/html,${long}`, `https://example.com/${long}`)
  assert.ok(Buffer.byteLength(JSON.stringify(summary)) < 950_000)
  const { summary: { target, frame = '', fields } } = await submitSummary({ ...all, fields: all.fields.slice(0, 1) }, PAGE, `https://example.com/${long}`)
  assert.deepEqual([target.length, frame.length], [10_000, 2_000])
  assert.deepEqual([fields[0]?.name.length, fields[0]?.label.length, fields[0]?.type.length, fields[0]?.value?.length], [200, 200, 200, 10_000])
})

test('what a press shows is masked and cut like the rest', async () => {
  const secret = 'Zq9-marker'
  const long = 'x'.repeat(300)
  const { summary } = await submitSummary(
    facts(
      [
        field({ value: `It is ${secret}`, byAgent: true, gone: true }),
        field({ value: '', taken: true }),
        field({ value: `rest of ${secret}`, taken: true }),
        field({ value: 'framed', frame: `https://example.com/${secret}/editor?q=1` }),
      ],
      { target: null, method: null, post: true, pressed: { role: `button ${secret}`, label: `Send ${secret} ${long}` }, near: `For ${secret} ${long}`, secrets: [secret] },
    ),
    PAGE,
    PAGE,
  )
  assert.ok(!JSON.stringify(summary).includes('Zq9'), JSON.stringify(summary))
  assert.deepEqual([summary.post, summary.target, summary.pressed?.role, summary.pressed?.label.length, summary.near?.length], [true, PAGE, 'button', 200, 200])
  const [first, second, part, third] = summary.fields
  assert.deepEqual([first?.value, first?.byAgent, first?.gone], ['It is ', true, true])
  assert.deepEqual([second?.taken, second && 'value' in second], [true, false])
  assert.deepEqual([part?.taken, part?.value], [true, 'rest of '])
  assert.equal(third?.frame, 'https://example.com//editor')
})

test('an address keeps its whole origin at every limit', async () => {
  // As long as the limits that a very large form can bring, where a cut would end at the host of the page.
  for (const length of [19, 39, 78, 156]) {
    const origin = `https://${'a.'.repeat(length)}`.slice(0, length - 1) + 'e'
    const evil = `${origin}.evil.test:8443`
    const limits = new Set<number>()
    for (const count of [0, 10, 40, 160]) {
      const values = Array.from({ length: count }, () => '\x01'.repeat(60))
      const fields = Array.from({ length: 500 }, () => field({ type: 'select-multiple', value: values.join(', '), values, frame: `${evil}/frame` }))
      const { summary } = await submitSummary(facts(fields, { target: `${evil}/steal?${'x'.repeat(9_000)}` }), `${origin}/page`, `${evil}/form`)
      assert.ok(Buffer.byteLength(JSON.stringify(summary)) <= 900_000)
      for (const address of [summary.target, summary.frame ?? '', summary.fields[0]?.frame ?? '']) assert.equal(new URL(address).origin, evil)
      limits.add(summary.target.length)
    }
    assert.ok(limits.has(evil.length), `the limit never fell below the origin: ${[...limits].join()}`)
  }
})

test('an address that is cut loses its user name first and never a part of its host', async () => {
  const target = async (address: string): Promise<string> => (await submitSummary(facts([], { target: address }), PAGE, PAGE)).summary.target
  assert.equal(await target(`https://example.com${'x'.repeat(10_000)}@evil.test/a`), 'https://evil.test/a')
  assert.equal(await target(`https://example.com.${'x'.repeat(10_000)}/a`), 'https: (the host is too long)')
  assert.equal(await target(`mailto:${'x'.repeat(10_000)}`), `mailto:${'x'.repeat(9_993)}`)
})

test('a text over its limit is noted, one at its limit is not', async () => {
  const cutTexts = async (fields: FieldFacts[], parts: Partial<SubmitFacts> = {}): Promise<SubmitSummary['cutTexts']> => {
    const { summary } = await submitSummary(facts(fields, parts), PAGE, PAGE)
    assert.equal(summary.cut, undefined)
    return summary.cutTexts
  }
  const x = (length: number): string => 'x'.repeat(length)
  const all = (label: number, value: number): Array<[FieldFacts[], Partial<SubmitFacts>?]> => [
    [[], { button: { label: x(label), name: '', value: '' } }],
    [[], { button: { label: '', name: x(label), value: '' } }],
    [[], { button: { label: '', name: 'b', value: x(value) } }],
    [[], { target: `https://a.example/${x(value - 18)}` }],
    [[field({ name: x(label) })]],
    [[field({ label: x(label) })]],
    [[field({ type: `x-${x(label - 2)}` })]],
    [[field({ type: 'file', files: [{ name: x(label), size: 1 }] })]],
    [[], { post: true, pressed: { role: x(label), label: '' } }],
    [[], { post: true, pressed: { role: '', label: x(label) } }],
    [[], { post: true, near: x(label) }],
  ]
  for (const [n, [fields, parts]] of all(200, 10_000).entries()) assert.equal(await cutTexts(fields, parts), undefined, `at the limit, ${n}`)
  for (const [n, [fields, parts]] of all(201, 10_001).entries()) assert.equal(await cutTexts(fields, parts), true, `over the limit, ${n}`)
  // The length of a value is in the summary.
  assert.equal(await cutTexts([field({ value: x(10_004), length: 10_004 })]), undefined)
})
