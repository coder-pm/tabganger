import assert from 'node:assert/strict'
import { test } from 'node:test'
import { startActing } from '../helpers/acting.ts'
import { waitFor } from '../helpers/wait.ts'
import { given } from '../site/server.ts'

/** As some frameworks do, the page copies what is typed into the attribute. */
const MIRRORED = `<form><input name="q" aria-label="Search"><input id="pw" type="password" name="password">
  <label><input type="radio" name="r" value="a"> A</label><label><input type="radio" name="r" value="b"> B</label><button type="button" id="b">B</button></form>
  <script>addEventListener('input', ({ target }) => target.setAttribute('value', target.value))</script>`

/** All of them are valid and find the password field when the guess is right. */
const VARIANTS = [
  '[value^="s"]',
  "[value^='s']",
  '[value^=s]',
  '[value^="S" i]',
  'input[type=password][value^="s"]',
  '#pw[value]',
  '[ value ^= "s" ]',
  '[/* a */value^="s"]',
  '[value^="s',
  '[VALUE^="s"]',
  '[Value^="s"]',
  'INPUT[vALUE*="ecret"]',
  '[\\76 alue^="s"]',
  '[\\56 alue^="s"]',
  '[\\000076alue^="s"]',
  '[v\\61lue^="s"]',
  '[va\\lue^="s"]',
  '[\\76\\61\\6c\\75\\65^="s"]',
  '[|value^="s"]',
  '[*|value^="s"]',
  ':is([value^="s"])',
  '#pw:is(#x, [value^="s"])',
  '#pw:not([value^="t"])',
  '#pw:not(:not([value^="s"]))',
  ':where([value^="s"])',
  'form:has([value^="s"])',
  'form:has(> #pw[value^="s"]) #pw',
  '#pw:is(url(x"), [value^="s"])',
  '#nothing, [value^="s"]',
  '[value^="s"], #nothing',
]

test('a selector that tests a value is refused on a page with a secret field', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open(given(MIRRORED))
  await page.fill('#pw', 'secret')
  assert.equal(VARIANTS.length, 30)
  for (const selector of VARIANTS) {
    assert.ok((await page.evaluate<number>(`document.querySelectorAll(${JSON.stringify(selector)}).length`)) > 0, selector)
    const { message } = await acting.fails(400, 'bad_request', [{ type: 'scroll', selector }])
    assert.match(message, /has the word "value" in it.*secret field.*use a ref or another selector/, selector)
  }
  const [selector] = VARIANTS
  // Every call that takes one.
  for (const action of [{ type: 'click' }, { type: 'type', text: 'x' }, { type: 'select', value: 'x' }, { type: 'upload', path: '/x' }, { type: 'wait' }]) {
    assert.match((await acting.fails(400, 'bad_request', [{ ...action, selector }])).message, /secret field/, action.type)
  }
  assert.match((await acting.formFails(400, 'bad_request', { fields: [{ selector, value: 'x' }] })).message, /secret field/)
  assert.match((await acting.formFails(400, 'bad_request', { fields: [{ selector: '[name=q]', value: 'x' }], submit: { selector } })).message, /secret field/)
  const call = acting.act([{ type: 'type', selector: 'input[name=q]', text: 'words' }, { type: 'click', selector: '#b' }])
  await acting.answer(await acting.question(), true)
  await call
  assert.equal(await page.inputValue('[name=q]'), 'words')
})

test('a pseudo class that tells two values of a secret field apart is refused', async (t) => {
  const acting = await startActing(t)
  // Each finds the field with the first value and not with the second one.
  const cases: Array<[selector: string, attributes: string, has: string, hasNot: string]> = [
    ['#pw:valid', 'pattern="s.*"', 'secret', 'other'],
    ['#pw:invalid', 'pattern="s.*"', 'other', 'secret'],
    ['#pw:\\69 nvalid', 'pattern="s.*"', 'other', 'secret'],
    ['#pw:/**/invalid', 'pattern="s.*"', 'other', 'secret'],
    ['form:has(:invalid) #pw', 'pattern="s.*"', 'other', 'secret'],
    ['#pw:user-valid', 'pattern="s.*"', 'secret', 'other'],
    ['#pw:user-invalid', 'pattern="s.*"', 'other', 'secret'],
    ['#pw:placeholder-shown', 'placeholder="p"', '', 'secret'],
    ['#pw:dir(rtl)', 'dir="auto"', '\u05d0', 'secret'],
    ['#pw:in-range', 'type="number" name="cvv" min="1" max="500"', '400', '600'],
    ['#pw:out-of-range', 'type="number" name="cvv" min="1" max="500"', '600', '400'],
  ]
  for (const [selector, attributes, has, hasNot] of cases) {
    const page = await acting.open(given(`<form><input id="pw" ${attributes} ${attributes.includes('type=') ? '' : 'type="password"'}><input id="next"></form>`))
    for (const [text, count] of [[has, 1], [hasNot, 0]] as const) {
      await page.click('#pw')
      await page.keyboard.type('1')
      await page.fill('#pw', text)
      await page.click('#next')
      assert.equal(await page.evaluate(`document.querySelectorAll(${JSON.stringify(selector)}).length`), count, `${selector} ${text}`)
      const { message } = await acting.fails(400, 'bad_request', [{ type: 'wait', selector, state: 'attached' }])
      assert.match(message, /pseudo class.*secret field/, selector)
    }
  }
  // Without a secret field they can be used.
  await acting.open(given('<input id="mail" type="email" required>'))
  await acting.act([{ type: 'type', selector: 'input:invalid', text: 'a@example.com' }])
})

test('a value can be tested on a page without a secret field, also in a frame or a shadow root', async (t) => {
  const acting = await startActing(t)
  const radios = '<input type="radio" name="r" value="a"><input type="radio" name="r" value="b"><input type="hidden" name="token" value="t">'
  const pick = [{ type: 'click', selector: '[value="b"]' }]
  const page = await acting.open(given(`${radios}<div id="host"></div><input id="login" aria-label="Login">`))
  await acting.act(pick)
  assert.equal(await page.isChecked('[value="b"]'), true)

  await page.evaluate(`document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<input type="password">'`)
  await acting.fails(400, 'bad_request', pick)
  await page.evaluate(`document.getElementById('host').shadowRoot.innerHTML = ''`)
  await acting.act(pick)

  await page.evaluate(`document.body.insertAdjacentHTML('beforeend', '<iframe srcdoc="<input type=password>"></iframe>')`)
  await waitFor('the frame', () => page.frames()[1]?.evaluate<boolean>(`document.querySelector('input') !== null`))
  await acting.fails(400, 'bad_request', pick)
  await page.evaluate(`document.querySelector('iframe').remove()`)
  await acting.act(pick)

  // It was a password field once.
  await page.evaluate(`document.getElementById('login').type = 'password'`)
  await acting.content()
  await page.evaluate(`document.getElementById('login').type = 'text'`)
  await acting.fails(400, 'bad_request', pick)
})
