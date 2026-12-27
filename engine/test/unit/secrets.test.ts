import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Field } from '../../src/secrets.ts'
import { hideSecrets, isSecret, secretTexts } from '../../src/secrets.ts'
import type { SnapshotNode } from '../../src/snapshot.ts'
import { elementsOf, leaveOutFrames, snapshotText } from '../../src/snapshot.ts'

const field = (fields: Partial<Field>): Field => ({ rendered: true, wasPassword: false, isDotted: false, ref: null, type: 'text', autocomplete: '', name: '', id: '', value: '', ...fields })

test('a secret field is known by its type, its autocomplete, its name or its id', () => {
  const secret: Array<Partial<Field>> = [
    { type: 'password' },
    ...['current-password', 'new-password', 'one-time-code', 'cc-number', 'cc-csc', 'cc-exp-month', 'CC-Name'].map((autocomplete) => ({ autocomplete })),
    { autocomplete: 'section-a billing cc-number' },
    { autocomplete: 'username webauthn  current-password' },
    ...['pass', 'userPassword', 'login_pwd', 'client-secret', 'apiToken', 'OTP', 'card_cvv', 'CVC2'].flatMap((word) => [{ name: word }, { id: word }]),
    { type: 'tel', name: 'otp' },
    { type: 'textarea', name: 'secret' },
    ...['cardnumber', 'card-num', 'cc-num', 'ccNumber', 'csc', 'security-code', 'securityCode', '2fa', 'mfa_code', 'IBAN', 'ssn', 'apikey', 'api-key', 'Kennwort', 'contraseña', 'senha', 'haslo', 'HASŁO'].map((name) => ({ name })),
    ...['pin', 'PIN', 'pin_code', 'card-pin', 'userPin', 'userPIN', 'pinCode', 'PINCode', 'pin1', 'new pin'].map((id) => ({ id })),
    { isDotted: true },
    // It was a password field and the page has made something else of it.
    ...['text', 'button', 'hidden'].map((type) => ({ type, wasPassword: true })),
    { type: '', name: ' Password' },
  ]
  for (const one of secret) assert.equal(isSecret(field(one)), true, JSON.stringify(one))
  const open: Array<Partial<Field>> = [
    {},
    { autocomplete: 'username' },
    { autocomplete: 'on' },
    { autocomplete: 'account' },
    { name: 'email', id: 'q' },
    ...['shipping', 'SHIPPING', 'spin', 'opinion', 'pinned', 'PINNED', 'Pinterest', 'account', 'postcode'].map((name) => ({ name })),
    { type: 'checkbox', isDotted: true },
    // What these have is not typed by anyone.
    ...['hidden', 'submit', 'button', 'reset', 'image', 'checkbox', 'radio', 'file'].map((type) => ({ type, name: 'token' })),
  ]
  for (const one of open) assert.equal(isSecret(field(one)), false, JSON.stringify(one))
})

const PAGE: SnapshotNode[] = [
  { role: 'textbox', name: 'User', ref: 'e1', text: 'ada' },
  { role: 'textbox', name: 'Password', ref: 'e2', text: 'pw: "x" 1', placeholder: 'Yours' },
  { role: 'row', name: 'Password pw: "x" 1 Show', ref: 'e3', children: ['pw: "x" 1', { role: 'button', name: 'Show', ref: 'e4' }] },
]
const user = field({ ref: 'e1', value: 'ada' })
const password = field({ ref: 'e2', type: 'password', value: 'pw: "x" 1' })

test('the value of a secret field leaves its element and the names around it', async () => {
  const shown = await hideSecrets(PAGE, [user, password])
  assert.equal(
    snapshotText(shown),
    [
      '- textbox "User" [ref=e1]: ada',
      '- textbox "Password" [ref=e2]:',
      '  - /placeholder: Yours',
      '- row "Password Show" [ref=e3]:',
      '  - text: ""',
      '  - button "Show" [ref=e4]',
    ].join('\n'),
  )
  assert.deepEqual(elementsOf(shown), [
    { ref: 'e1', role: 'textbox', name: 'User', value: 'ada' },
    { ref: 'e2', role: 'textbox', name: 'Password', placeholder: 'Yours' },
    { ref: 'e4', role: 'button', name: 'Show' },
  ])
})

test('a secret field without a ref in the snapshot hides every value', async () => {
  for (const ref of [null, 'e99']) {
    const text = snapshotText(await hideSecrets(PAGE, [user, password, field({ type: 'password', ref })]))
    assert.ok(!text.includes('ada') && text.includes('"User"'))
  }
})

test('a secret field that is not drawn takes only its own value away', async () => {
  const closed = field({ type: 'password', value: 'Show', rendered: false })
  const text = snapshotText(await hideSecrets(PAGE, [user, password, closed]))
  assert.ok(text.includes('ada') && !text.includes('Show'), text)
})

test('a value is not shown when nobody saw its field', async () => {
  assert.ok(!snapshotText(await hideSecrets(PAGE, [password])).includes('ada'))
  // The field was there right before the snapshot and is gone right after it.
  const text = snapshotText(await hideSecrets(PAGE, [user], [user, password]))
  assert.ok(!text.includes('pw:') && text.includes('ada'))
  for (const role of ['textbox', 'searchbox', 'spinbutton', 'combobox', 'slider']) {
    assert.deepEqual(await hideSecrets([{ role, ref: 'e1', text: '5' }], []), [{ role, ref: 'e1' }])
  }
  // An input with another role.
  const odd: SnapshotNode[] = [{ role: 'group', ref: 'e5', text: 'pw-value' }]
  assert.equal(snapshotText(await hideSecrets(odd, [field({ ref: 'e5', type: 'password', value: '' })])), '- group [ref=e5]')
})

test('a short value is taken out only where it is a word of its own', async () => {
  const nodes: SnapshotNode[] = [
    { role: 'checkbox', name: 'Use code 12', ref: 'e1' },
    { role: 'link', name: 'Route 128', ref: 'e2' },
    { role: 'textbox', ref: 'e3', text: '12' },
  ]
  const text = snapshotText(await hideSecrets(nodes, [field({ ref: 'e3', name: 'cvv', value: '12' })]))
  assert.equal(text, '- checkbox "Use code" [ref=e1]\n- link "Route 128" [ref=e2]\n- textbox [ref=e3]')
})

test('a text that means something else in YAML is quoted', () => {
  const texts = ['12', 'yes', 'a: b', '- a', ' a', 'a #b', '{a}', '"a"', '[a', 'a\nb', '\u0085', 'plain: text', 'a:b', "it's"]
  assert.deepEqual(
    texts.map((text) => snapshotText([{ role: 'textbox', text }])),
    ['"12"', '"yes"', '"a: b"', '"- a"', '" a"', '"a #b"', '"{a}"', '"\\"a\\""', '"[a"', '"a\\nb"', '"\\x85"', '"plain: text"', 'a:b', "it's"].map(
      (text) => `- textbox: ${text}`,
    ),
  )
  assert.equal(snapshotText([{ role: 'button', name: "Tom's: x", ref: 'e1' }]), `- 'button "Tom''s: x" [ref=e1]'`)
})

test('a value is taken out of placeholders and addresses, however it is encoded', async () => {
  const secret = 'Zq9 ü+(1)'
  const nodes: SnapshotNode[] = [
    { role: 'textbox', ref: 'e1', placeholder: `Not ${secret}` },
    { role: 'link', name: 'A', url: `/y#${secret}`, ref: 'e2' },
    { role: 'link', name: 'B', url: `https://example.com/${encodeURIComponent(secret)}/z?q=${new URLSearchParams([['', secret]]).toString().slice(1)}&r=%5aq9%20%c3%bc%2B%281%29`, ref: 'e3' },
    { role: 'iframe', baseURI: `https://example.com/?${encodeURI(secret)}` },
  ]
  const shown = await hideSecrets(nodes, [field({ ref: 'e9', type: 'password', value: secret, rendered: false })])
  assert.deepEqual(shown, [
    { role: 'textbox', ref: 'e1', placeholder: 'Not' },
    { role: 'link', name: 'A', url: '/y#', ref: 'e2' },
    { role: 'link', name: 'B', url: 'https://example.com//z?q=&r=', ref: 'e3' },
    { role: 'iframe', baseURI: 'https://example.com/?' },
  ])
})

test('a value is taken out of an address that is in another one, and what a removal puts together too', async () => {
  const urlOf = async (value: string, url: string): Promise<string | undefined> =>
    ((await hideSecrets([{ role: 'link', url }], [field({ type: 'password', value, rendered: false })]))[0] as SnapshotNode).url
  const secret = 'pa@ss word'
  let encoded = secret
  for (let level = 1; level <= 3; level++) {
    encoded = encodeURIComponent(encoded)
    assert.equal(await urlOf(secret, `https://example.com/?next=${encoded}&b=1`), 'https://example.com/?next=&b=1', String(level))
  }
  // As a form encodes it, inside of an address.
  assert.equal(await urlOf(secret, 'https://example.com/?next=%2Flogin%3Fp%3Dpa%2540ss%2Bword'), 'https://example.com/?next=%2Flogin%3Fp%3D')
  assert.equal(await urlOf('abcd', 'https://example.com/?q=ab%61bcdcd'), 'https://example.com/?q=')
  assert.equal(await urlOf('abcd', 'https://example.com/?q=ababababcdcdcdcd'), 'https://example.com/?q=')
  // Text that only looks encoded stays as it is.
  assert.equal(await urlOf(secret, 'https://example.com/?q=100%25%20%zz+%2525'), 'https://example.com/?q=100%25%20%zz+%2525')
})

test('the chosen option of a list is not marked when there are too many secrets to look for', async () => {
  const nodes: SnapshotNode[] = [{ role: 'combobox', name: 'PIN', ref: 'e1', children: [{ role: 'option', name: 'one' }, { role: 'option', name: 'two', selected: true, ref: 'e3' }] }]
  const many = Array.from({ length: 501 }, (_, n) => field({ type: 'password', value: `secret-${n}`, rendered: false }))
  const shown = await hideSecrets(nodes, [field({ ref: 'e1', type: 'select-one', name: 'pin', value: 'two' }), ...many])
  assert.ok(!snapshotText(shown).includes('selected'), snapshotText(shown))
  assert.ok(elementsOf(shown).every(({ selected }) => selected === undefined))
})

test('a secret list keeps all of its options and does not mark the chosen one', async () => {
  const nodes: SnapshotNode[] = [
    { role: 'combobox', ref: 'e1', children: [{ role: 'option', name: '01' }, { role: 'option', name: 'month-two', selected: true }] },
    { role: 'paragraph', text: '01 and month-two' },
  ]
  const list = field({ ref: 'e1', type: 'select-one', autocomplete: 'cc-exp-month', value: 'month-two', parts: ['01', 'month-two'] })
  assert.deepEqual(await hideSecrets(nodes, [list]), [
    { role: 'combobox', ref: 'e1', children: [{ role: 'option', name: '01' }, { role: 'option', name: 'month-two' }] },
    { role: 'paragraph', text: '01 and' },
  ])
  // The text of the page has no elements, so there every option counts.
  assert.deepEqual(new Set(secretTexts([list])), new Set(['01', 'month-two']))
})

test('the host of an address stays and a name in front of it does not', async () => {
  const nodes: SnapshotNode[] = [{ role: 'link', url: 'https://ada:example@example.com/example' }]
  assert.deepEqual(await hideSecrets(nodes, [field({ type: 'password', value: 'example', rendered: false })]), [{ role: 'link', url: 'https://ada:@example.com/' }])
})

test('a short value is taken out next to a punctuation mark and not out of a longer word', async () => {
  const texts = ['Use code (731)', 'PIN:731', '731.', '731', 'Room 7312', 'a731', '731é']
  const nodes = texts.map((name): SnapshotNode => ({ role: 'button', name }))
  assert.deepEqual(
    (await hideSecrets(nodes, [field({ type: 'password', value: '731', rendered: false })])).map(({ name }) => name),
    ['Use code ()', 'PIN:', '.', '', 'Room 7312', 'a731', '731é'],
  )
})

test('a field that was secret before the snapshot or that repeats a secret has no value', async () => {
  const [before, after] = [field({ ref: 'e2', type: 'password', value: 'old' }), field({ ref: 'e2', value: 'pw: "x" 1' })]
  const text = snapshotText(await hideSecrets(PAGE.slice(0, 2), [user, after], [user, before]))
  assert.ok(text.includes('ada') && !text.includes('pw:'), text)
  const copy: SnapshotNode[] = [{ role: 'textbox', ref: 'e1', text: 'my pw-value' }]
  assert.equal(snapshotText(await hideSecrets(copy, [field({ ref: 'e1', value: 'my pw-value' }), field({ type: 'password', value: 'pw-value', rendered: false })])), '- textbox [ref=e1]')
})

test('nothing in a secret editable element is shown', async () => {
  const nodes: SnapshotNode[] = [
    { role: 'generic', ref: 'e1', children: ['one', { role: 'strong', text: 'two' }] },
    { role: 'paragraph', text: 'only two' },
  ]
  const editable = field({ ref: 'e1', type: '', id: 'password', value: 'onetwo', parts: ['one', 'two'] })
  assert.equal(snapshotText(await hideSecrets(nodes, [editable])), '- generic [ref=e1]\n- paragraph: only')
})

test('a frame that was not seen is replaced by a note', () => {
  const frame = (ref: string, text: string): SnapshotNode => ({ role: 'iframe', ref, children: [{ role: 'paragraph', text }] })
  const nodes: SnapshotNode[] = [{ role: 'generic', children: ['text', frame('e1', 'seen'), frame('e2', 'secret')] }]
  assert.equal(
    snapshotText(leaveOutFrames(nodes, new Set(['e1']))),
    '- generic:\n  - text: text\n  - iframe [ref=e1]:\n    - paragraph: seen\n  - note: A frame did not answer in time and was left out.',
  )
})

/** Every key of a node that can hold a text of the page. */
const texts = (text: string): SnapshotNode => ({
  role: 'button',
  name: text,
  text,
  url: `/${text}`,
  baseURI: `https://example.com/${text}`,
  placeholder: text,
  hint: { text, from: 'id' },
  dates: [{ text, from: 'datetime' }],
  time: text,
  children: [text, { role: 'paragraph', text }],
})

test('a secret is in no text of an element, also in one that the code does not know', async () => {
  const states = { ref: 'e1', checked: 'mixed', disabled: true, expanded: true, active: true, invalid: 'spelling', level: 2, pressed: true, required: true, selected: true, ariaHidden: true, cursor: 'pointer', editable: true, multiline: true, maxLength: 3 } as const
  const secret = field({ type: 'password', value: 'pw-value', rendered: false })
  const nodes = [{ ...texts('pw-value'), ...states, title: 'pw-value', more: { text: 'pw-value' } } as SnapshotNode]
  assert.deepEqual(await hideSecrets(nodes, [secret]), [{ role: 'button', ...states, name: '', text: '', url: '/', baseURI: 'https://example.com/', children: ['', { role: 'paragraph', text: '' }] }])
  // With too many of them no text is left.
  const many = Array.from({ length: 501 }, (_, n) => field({ type: 'password', value: `pw-${n}`, rendered: false }))
  assert.deepEqual((await hideSecrets(nodes, many)).slice(1), [{ role: 'button', ...states, children: [{ role: 'paragraph' }] }])
  // An unknown key is not shown without a secret either.
  assert.deepEqual(Object.keys((await hideSecrets(nodes, []))[0] ?? {}).filter((key) => key === 'title' || key === 'more'), [])
})

test('a hint and a date are cut after the secrets are out of them', async () => {
  const hint = { text: `${'x'.repeat(75)}pw-value-0123`, from: 'id' as const }
  const secret = field({ type: 'password', value: 'pw-value-0123', rendered: false })
  // The part of a date that would be shown ends in the middle of the secret.
  const nodes: SnapshotNode[] = [{ role: 'button', hint }, { role: 'time', dates: [{ text: `${'x'.repeat(35)}pw-value-0123`, from: 'datetime' }] }]
  assert.deepEqual(await hideSecrets(nodes, [secret]), [{ role: 'button', hint: { text: 'x'.repeat(75), from: 'id' } }, { role: 'time' }])
  assert.deepEqual(await hideSecrets([{ role: 'button', hint: { text: 'x'.repeat(200), from: 'id' } }], []), [{ role: 'button', hint: { text: 'x'.repeat(80), from: 'id' } }])
})

test('a date that shows a secret only in its other form is left out', async () => {
  const nodes: SnapshotNode[] = [{ role: 'time', dates: [{ text: '2026-12-23T21:00:00Z', from: 'datetime' }] }]
  const time = (await hideSecrets(nodes, []))[0]?.time
  assert.ok(time)
  assert.deepEqual(await hideSecrets(nodes, [field({ type: 'password', value: time, rendered: false })]), [{ role: 'time' }])
})

test('the value of an editable element is shown whole or not at all', async () => {
  const nodes = (text: string): SnapshotNode[] => [{ role: 'textbox', ref: 'e1', editable: true, text, children: [{ role: 'link', name: 'pw value', ref: 'e2' }] }]
  const secret = field({ type: 'password', value: 'pw value', rendered: false })
  const shown = async (text: string): Promise<string> => snapshotText(await hideSecrets(nodes(text), [secret, field({ ref: 'e1', type: '', value: text })]))
  assert.equal(await shown('one\ntwo'), '- textbox [editable] [ref=e1]:\n  - text: "one\\ntwo"\n  - link [ref=e2]')
  for (const text of ['my pw value', 'my\npw\nvalue']) assert.equal(await shown(text), '- textbox [editable] [ref=e1]:\n  - link [ref=e2]')
  // In one line this secret is too short to be looked for within a word.
  const short = field({ type: 'textarea', name: 'secret', value: 'x\n\ny', rendered: false })
  const [node] = await hideSecrets(nodes('ax\n\nyb'), [short, field({ ref: 'e1', type: '', value: 'ax\n\nyb' })])
  assert.equal(node?.text, undefined)
})
