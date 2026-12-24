import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Field } from '../../src/secrets.ts'
import { hideSecrets, isSecret } from '../../src/secrets.ts'
import type { SnapshotNode } from '../../src/snapshot.ts'
import { elementsOf, snapshotText } from '../../src/snapshot.ts'

const field = (fields: Partial<Field>): Field => ({ rendered: true, ref: null, type: 'text', autocomplete: '', name: '', id: '', value: '', ...fields })

test('a secret field is known by its type, its autocomplete, its name or its id', () => {
  const secret: Array<Partial<Field>> = [
    { type: 'password' },
    ...['current-password', 'new-password', 'one-time-code', 'cc-number', 'cc-csc', 'cc-exp-month', 'CC-Name'].map((autocomplete) => ({ autocomplete })),
    { autocomplete: 'section-a billing cc-number' },
    { autocomplete: 'username webauthn  current-password' },
    ...['pass', 'userPassword', 'login_pwd', 'client-secret', 'apiToken', 'OTP', 'card_cvv', 'CVC2'].flatMap((word) => [{ name: word }, { id: word }]),
    { type: 'tel', name: 'otp' },
    { type: 'textarea', name: 'secret' },
  ]
  for (const one of secret) assert.equal(isSecret(field(one)), true, JSON.stringify(one))
  const open: Array<Partial<Field>> = [
    {},
    { autocomplete: 'username' },
    { autocomplete: 'on' },
    { autocomplete: 'account' },
    { name: 'email', id: 'q' },
    // What these have is not typed by anyone.
    ...['hidden', 'submit', 'button', 'checkbox', 'radio', 'file'].map((type) => ({ type, name: 'token' })),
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

test('the value of a secret field leaves its element and the names around it', () => {
  const shown = hideSecrets(PAGE, [user, password])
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
    { ref: 'e2', role: 'textbox', name: 'Password' },
    { ref: 'e4', role: 'button', name: 'Show' },
  ])
})

test('a secret field without a ref in the snapshot hides every value', () => {
  for (const ref of [null, 'e99']) {
    const text = snapshotText(hideSecrets(PAGE, [user, password, field({ type: 'password', ref })]))
    assert.ok(!text.includes('ada') && text.includes('"User"'))
  }
})

test('a secret field that is not drawn takes only its own value away', () => {
  const closed = field({ type: 'password', value: 'Show', rendered: false })
  const text = snapshotText(hideSecrets(PAGE, [user, password, closed]))
  assert.ok(text.includes('ada') && !text.includes('Show'), text)
})

test('a value is not shown when nobody saw its field', () => {
  assert.ok(!snapshotText(hideSecrets(PAGE, [password])).includes('ada'))
  // The field was there right before the snapshot and is gone right after it.
  const text = snapshotText(hideSecrets(PAGE, [user], [user, password]))
  assert.ok(!text.includes('pw:') && text.includes('ada'))
  // An input with another role.
  const odd: SnapshotNode[] = [{ role: 'group', ref: 'e5', text: 'pw-value' }]
  assert.equal(snapshotText(hideSecrets(odd, [field({ ref: 'e5', type: 'password', value: '' })])), '- group [ref=e5]')
})

test('a short value is taken out only where it is a word of its own', () => {
  const nodes: SnapshotNode[] = [
    { role: 'checkbox', name: 'Use code 12', ref: 'e1' },
    { role: 'link', name: 'Route 128', ref: 'e2' },
    { role: 'textbox', ref: 'e3', text: '12' },
  ]
  const text = snapshotText(hideSecrets(nodes, [field({ ref: 'e3', name: 'cvv', value: '12' })]))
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
