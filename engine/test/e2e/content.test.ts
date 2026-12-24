import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { SummaryField } from '../../src/submit-summary.ts'
import { startActing } from '../helpers/acting.ts'
import type { Page } from '../helpers/user.ts'
import { waitFor } from '../helpers/wait.ts'
import { given } from '../site/server.ts'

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
  // The format is the one of Patchright with one more mark. Nothing is hidden on this page.
  assert.match(content.snapshot, /textbox "Editable" \[editable\]/)
  assert.equal(content.snapshot.replace(' [editable]', ''), await page.ariaSnapshot({ mode: 'ai' }))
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
  assert.deepEqual(element('link', 'A link'), { role: 'link', name: 'A link', url: '#linked' })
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

const SHOW = `<input id="login" type="password" aria-label="Login"><input id="plain" aria-label="Plain" value="plain-value">
  <button id="show" type="button" onclick="document.getElementById('login').type = 'text'">Show</button>`

test('a password field stays secret after a button has made it a text field', async (t) => {
  const acting = await startActing(t)
  for (const isReadBefore of [true, false]) {
    const page = await acting.open(given(SHOW))
    await page.fill('#login', 'pw-marker')
    if (isReadBefore) await acting.content()
    // The user can press it too, but the engine must have seen the field before that.
    if (isReadBefore) await page.click('#show')
    else await acting.act([{ type: 'click', selector: '#show' }])
    assert.equal(await page.getAttribute('#login', 'type'), 'text')
    for (let n = 0; n < 2; n++) {
      const content = await acting.content()
      assert.ok(!JSON.stringify(content).includes('pw-marker'), content.snapshot)
      assert.match(content.snapshot, /textbox "Login"/)
      assert.match(content.snapshot, /textbox "Plain" \[ref=e\d+\]: plain-value/)
    }
  }
})

test('a text field that takes the place of a password field is secret', async (t) => {
  const acting = await startActing(t)
  const swap = (attributes: string): string => `<form method="post" action="/posted"><div><input id="login" name="entry" type="password" aria-label="Login"></div>
    <input id="plain" name="plain" aria-label="Plain" value="plain-value"><button id="send">Send</button></form>
    <button id="show" type="button" onclick="const old = document.getElementById('login'); old.outerHTML = '<input ${attributes} type=text aria-label=Login value=' + old.value + '>'">Show</button>`
  for (const attributes of ['name=entry', 'id=login']) {
    const page = await acting.open(given(swap(attributes)))
    await page.fill('#login', 'pw-marker')
    await acting.act([{ type: 'click', selector: '#show' }])
    assert.equal(await page.inputValue('[aria-label=Login]'), 'pw-marker')
    assert.equal(await page.getAttribute('[aria-label=Login]', 'type'), 'text')
    const content = await acting.content()
    assert.ok(!JSON.stringify(content).includes('pw-marker'), content.snapshot)
    assert.match(content.snapshot, /textbox "Login"/)
    assert.match(content.snapshot, /textbox "Plain" \[ref=e\d+\]: plain-value/)
    const call = acting.fails(403, 'approval_denied', [{ type: 'click', selector: '#send' }])
    const question = await acting.question(acting.questions.length)
    await acting.answer(question, false)
    await call
    assert.ok(!JSON.stringify(question).includes('pw-marker'))
    assert.deepEqual((question.summary.fields as SummaryField[]).map(({ label, masked, value }) => [label, masked, value]), [
      ['Login', true, undefined],
      ['Plain', false, 'plain-value'],
    ])
  }
})

test('a field with the name of a password field that comes after it is secret', async (t) => {
  const acting = await startActing(t)
  // The page makes the form and sends it in one go, so the engine sees it for the first time in the question.
  await acting.open(
    given(`<div id="place"></div><button id="go" type="button" onclick="document.getElementById('place').innerHTML =
      '<form method=post action=/posted><input name=entry value=text-marker><input name=entry type=password value=pw-marker></form>'; document.forms[0].requestSubmit()">Go</button>`),
  )
  const call = acting.act([{ type: 'click', selector: '#go' }])
  const question = await acting.question()
  await acting.answer(question, true)
  assert.equal((await call).title, 'Posted')
  assert.deepEqual((question.summary.fields as SummaryField[]).map(({ masked }) => masked), [true, true])
})

test('a password field from another frame, one drawn with dots and an editable one are secret', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open(given('<input id="plain" aria-label="Plain" value="plain-value"><iframe srcdoc="<input id=moved type=password value=moved-marker>"></iframe>'))
  await waitFor('the frame', () => page.evaluate<boolean>(`Boolean(document.querySelector('iframe').contentDocument?.getElementById('moved'))`))
  await page.evaluate(`document.body.append(document.querySelector('iframe').contentDocument.getElementById('moved'))`)
  await page.evaluate(`document.body.insertAdjacentHTML('beforeend', '<input style="-webkit-text-security: disc" value="dotted-marker">' +
    '<div id="password" contenteditable>one-marker <b>two-marker</b></div><div contenteditable aria-label="API key" role="textbox">key-marker</div><div contenteditable>open-text</div>')`)
  // The test itself has put them into the address.
  const content = { ...(await acting.content()), url: '' }
  assert.ok(!JSON.stringify(content).includes('marker'), JSON.stringify(content))
  assert.match(content.snapshot, /textbox "Plain" \[ref=e\d+\]: plain-value/)
  assert.match(content.snapshot, /open-text/)
})

test('a secret is also taken out of the title, the text, the placeholders and the links', async (t) => {
  const acting = await startActing(t, { textLength: 1_000 })
  const page = await acting.open(
    given(`<input type="password" value="Zq9 mark/er"><p>First Zq9 mark/er</p><p>Second</p><input placeholder="Not Zq9 mark/er">
      <a href="/y?q=Zq9+mark%2Fer#Zq9%20mark/er">Link</a><input name="cvv" value="731"><button>PIN:731</button>`),
  )
  await page.evaluate(`document.title = 'Mail of Zq9 mark/er'`)
  const content = await acting.content()
  const answer = JSON.stringify({ ...content, url: '' })
  assert.ok(!answer.includes('Zq9') && !answer.includes('mark') && !answer.includes('731'), answer)
  assert.equal(content.title, 'Mail of')
  assert.match(content.text, /First \n+Second/)
  assert.match(content.snapshot, /\/url: \/y\?q=#/)
  // No half of a secret where the text is cut.
  await page.evaluate(`document.body.innerHTML = '<input type="password" value="pw-marker-0123456789"><p>' + 'x'.repeat(990) + 'pw-marker-0123456789</p>'`)
  const { text, truncated } = await acting.content()
  assert.deepEqual([text, truncated], ['x'.repeat(990), false])
})

test('a secret is taken out of the text in the case in which the page draws it', async (t) => {
  const acting = await startActing(t)
  await acting.open(
    given(`<input type="password" value="Hunter2xyz"><input name="cvv" value="a7"><p style="text-transform:uppercase">loud Hunter2xyz</p>
      <p style="text-transform:lowercase">Quiet Hunter2xyz</p><p style="text-transform:uppercase">Code a7 of A72</p>`),
  )
  const { text, snapshot } = await acting.content()
  assert.deepEqual(text.split(/\s*\n\s*/), ['LOUD', 'quiet', 'CODE  OF A72'])
  assert.ok(!snapshot.includes('unter2'), snapshot)
})

test('the text does not tell which option of a secret list is chosen', async (t) => {
  const acting = await startActing(t)
  await acting.open(given('<select autocomplete="cc-exp-month"><option>month-a</option><option selected>month-b</option><option>month-c</option></select><p>Rest</p>'))
  const { text } = await acting.content()
  assert.ok(!text.includes('month') && text.includes('Rest'), text)
})

test('a frame that does not say which fields it has is left out', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open(given('<p>Around</p><iframe srcdoc="<label>Password <input type=password value=pw-marker></label><p>inside-marker</p>"></iframe>'))
  await waitFor('the frame', async () => (await acting.content()).snapshot.includes('inside-marker'))
  const frame = page.frames()[1]
  assert.ok(frame)
  const evaluate = frame.evaluate.bind(frame) as (...args: unknown[]) => Promise<unknown>
  /** The frame is too busy for the first questions about its fields. */
  const silence = (count: number): void => {
    let left = count
    frame.evaluate = ((...args: unknown[]) => (left-- > 0 ? new Promise(() => {}) : evaluate(...args))) as typeof frame.evaluate
  }
  // One that was silent once is not waited for again.
  for (const count of [1, 2]) {
    silence(count)
    const start = performance.now()
    // The test itself has put them into the address.
    const content = { ...(await acting.content()), url: '' }
    assert.ok(performance.now() - start < 3_500)
    assert.ok(!JSON.stringify(content).includes('marker'), content.snapshot)
    assert.match(content.snapshot, /Around[^]*- note: A frame did not answer in time and was left out\./)
  }
  silence(0)
  assert.match((await acting.content()).snapshot, /inside-marker/)
})
