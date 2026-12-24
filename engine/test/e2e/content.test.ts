import assert from 'node:assert/strict'
import { test } from 'node:test'
import { startActing } from '../helpers/acting.ts'
import type { Page } from '../helpers/user.ts'

const SECRETS = { pass: 'pw-marker-1', code: 'code-marker-2', cvv: 'cvv-marker-3' }

/** Types into the fields as a user or a password manager would. */
async function fillSecrets(page: Page, place: string): Promise<void> {
  const root = place === 'frame' ? page.frameLocator('iframe') : page.locator(place === 'shadow' ? '#host' : 'body')
  // The page and its shadow root have the same ids. The first is the one in the page.
  for (const [id, value] of Object.entries({ ...SECRETS, plain: 'plain-value' })) {
    await root.locator(`#${id}`).first().fill(`${place}-${value}`)
  }
}

test('the content has address, title, text, snapshot and elements', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open('/form')
  await page.fill('#name', 'Ada')
  await page.check('#agree')
  await page.selectOption('#size', 'm')
  const content = await acting.content()
  assert.deepEqual(Object.keys(content), ['url', 'title', 'text', 'truncated', 'snapshot', 'elements'])
  assert.deepEqual([content.url, content.title, content.truncated], [`${acting.site.url}/form`, 'Form', false])
  assert.match(content.text, /^Form\n[^]*A link/)
  assert.ok(!content.text.includes('Ada'))
  // The format is the one of Patchright. Nothing is hidden on this page.
  assert.equal(content.snapshot, await page.ariaSnapshot({ mode: 'ai' }))
  const element = (role: string, name: string): unknown => {
    const { ref = '', ...rest } = content.elements.find((one) => one.role === role && one.name === name) ?? {}
    assert.match(ref, /^e\d+$/, `${role} ${name}`)
    assert.ok(content.snapshot.includes(`[ref=${ref}]`))
    return rest
  }
  assert.deepEqual(element('textbox', 'Name'), { role: 'textbox', name: 'Name', value: 'Ada' })
  assert.deepEqual(element('checkbox', 'Agree'), { role: 'checkbox', name: 'Agree', checked: true })
  assert.deepEqual(element('combobox', 'Size'), { role: 'combobox', name: 'Size', value: 'Medium' })
  assert.deepEqual(element('slider', 'Volume'), { role: 'slider', name: 'Volume', value: '5' })
  assert.deepEqual(element('button', 'Disabled'), { role: 'button', name: 'Disabled', disabled: true })
  assert.deepEqual(element('link', 'A link'), { role: 'link', name: 'A link' })
})

test('the values of secret fields are in no part of the content', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open('/secrets')
  for (const place of ['page', 'frame', 'shadow']) await fillSecrets(page, place)
  await page.fill('#inner', '4711')
  const raw = await page.ariaSnapshot({ mode: 'ai' })
  const { snapshot, elements } = await acting.content()
  const answer = JSON.stringify(await acting.content())
  for (const place of ['page', 'frame', 'shadow']) {
    for (const value of Object.values(SECRETS)) {
      assert.ok(raw.includes(`${place}-${value}`), 'the snapshot of the browser has it')
      assert.ok(!answer.includes(`${place}-${value}`), `${place}-${value}`)
    }
    assert.ok(snapshot.includes(`${place}-plain-value`), place)
    assert.ok(elements.some(({ value }) => value === `${place}-plain-value`), place)
  }
  // The name of the check box around a field has its value in it.
  assert.match(raw, /checkbox "Use code 4711"/)
  assert.ok(!answer.includes('4711'))
  assert.match(snapshot, /checkbox "Use code"/)
  // The fields themselves are there.
  assert.equal(elements.filter(({ role, name }) => role === 'textbox' && name === 'Password').length, 3)
})

test('no value is shown when a secret field can not be matched', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open('/secrets/unmatched')
  await page.fill('#plain', 'plain-value')
  await page.fill('#pass', 'pw-marker')
  assert.match(await page.ariaSnapshot({ mode: 'ai' }), /textbox \[active\]: pw-marker/)
  const content = await acting.content()
  assert.ok(!JSON.stringify(content).includes('pw-marker'))
  assert.ok(!JSON.stringify(content).includes('plain-value'))
  assert.match(content.snapshot, /textbox "Plain"/)
})

test('a password field in a closed dialog leaves the other values', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open('/')
  await page.evaluate(`document.body.innerHTML = '<input id="plain" aria-label="Plain" value="plain-value"><p>Hint pw-marker</p><button>Use pw-marker</button><dialog><input type="password" value="pw-marker"></dialog>'`)
  const { snapshot, elements } = await acting.content()
  assert.match(snapshot, /textbox "Plain" \[ref=e\d+\]: plain-value/)
  assert.ok(!snapshot.includes('pw-marker') && !JSON.stringify(elements).includes('pw-marker'), snapshot)
})

test('a list with a card in it is treated as a secret field', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open('/')
  await page.evaluate(`document.body.innerHTML = '<select aria-label="Month" autocomplete="cc-exp-month"><option>01</option><option selected>month-marker</option></select><select aria-label="Size"><option>S</option><option selected>M</option></select>'`)
  const { snapshot, elements } = await acting.content()
  assert.match(snapshot, /option "M" \[selected\]/)
  assert.equal(elements.find(({ name }) => name === 'Month')?.value, undefined)
  // Which one is chosen is the secret. The choices are not.
  assert.match(snapshot, /combobox "Month"/)
  assert.equal(snapshot.match(/\[selected\]/g)?.length, 1, snapshot)
})

test('a long text is cut', async (t) => {
  const acting = await startActing(t, { textLength: 1_000 })
  await acting.open('/text?n=1000')
  const whole = await acting.content()
  assert.deepEqual([whole.text.length, whole.truncated], [1_000, false])
  await acting.open('/text?n=1001')
  const part = await acting.content()
  assert.deepEqual([part.text.length, part.truncated], [1_000, true])
})

test('a page whose frame never loads can be read', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open('/')
  await page.evaluate(`document.body.insertAdjacentHTML('beforeend', '<iframe src="/silent"></iframe><input value="here">')`)
  assert.match((await acting.content()).snapshot, /textbox \[ref=e\d+\]: here/)
})
