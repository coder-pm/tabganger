import assert from 'node:assert/strict'
import type { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Acting } from '../helpers/acting.ts'
import { eventsOf, startActing } from '../helpers/acting.ts'
import type { Page } from '../helpers/user.ts'
import { waitFor } from '../helpers/wait.ts'
import { given } from '../site/server.ts'

const click = (selector: string): object => ({ type: 'click', selector })
const type = (selector: string, text: string, more: object = {}): object => ({ type: 'type', selector, text, ...more })
const valueOf = (page: Page, id: string): Promise<string> => page.evaluate<string>(`document.getElementById('${id}').value`)
const inForm = (fields: string): string => `<form id="f" method="post" action="/posted">${fields}<button id="s">Save</button></form>`

const setAsks = (acting: Acting, askBeforeSubmit: boolean): Promise<unknown> =>
  acting.engine.ok({ type: 'profiles.update', profileId: acting.profileId, askBeforeSubmit })

test('the wheel does not change the value of a field with the focus', async (t) => {
  const acting = await startActing(t)
  await setAsks(acting, false)
  const spacer = (height: number): string => `<div style="height:${height}px"></div>`
  for (const listener of ['', `<script>addEventListener('wheel', () => {}, { passive: false })</script>`]) {
    await acting.open(given(inForm(`${spacer(300)}<input id="amount" name="amount" type="number">${spacer(3_000)}<input id="note" name="note">`) + listener))
    const { submitted } = await acting.form({ fields: [{ selector: '#amount', value: '100' }, { selector: '#note', value: 'n' }], submit: true })
    assert.deepEqual([submitted, acting.site.posts.splice(0)], [true, [{ path: '/posted', body: 'amount=100&note=n' }]])
  }
  for (const field of ['<input id="n" type="number" value="5">', '<input id="n" type="number" value="5" style="width:100%">', '<input id="n" type="range" value="5">', '<input id="n" type="time" value="05:00">', '<select id="n"><option>5</option><option>6</option></select>']) {
    const page = await acting.open(given(`${spacer(300)}${field}${spacer(3_000)}<script>addEventListener('wheel', () => {}, { passive: false })</script>`))
    await acting.act([click('#n')])
    const before = await valueOf(page, 'n')
    await acting.act([{ type: 'scroll', dy: 600 }])
    await waitFor('the page to move', async () => (await page.evaluate<number>('scrollY')) === 600, 2_000)
    assert.equal(await valueOf(page, 'n'), before, field)
    assert.equal(await page.evaluate(`document.activeElement.id`), 'n')
  }
})

test('the wheel is refused when the field with the focus is everywhere', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open(given('<input id="n" type="number" value="5" style="position:fixed;inset:0;width:100%;height:100%"><script>addEventListener("wheel", () => {}, { passive: false })</script>'))
  await acting.act([click('#n')])
  assert.match((await acting.fails(400, 'bad_request', [{ type: 'scroll', dy: 300 }])).message, /fills the window/)
  assert.equal(await valueOf(page, 'n'), '5')
})

test('a form that the page sends when its last field is full counts as sent', async (t) => {
  const acting = await startActing(t)
  await acting.open(given(`${inForm('<input id="code" name="code">')}<script>document.getElementById('code').oninput = (event) => { if (event.target.value.length === 3) event.target.form.requestSubmit() }</script>`))
  const call = acting.form({ fields: [{ selector: '#code', value: '123' }], submit: true })
  await acting.answer(await acting.question(), true)
  assert.deepEqual([(await call).submitted, (await call).title, acting.site.posts], [true, 'Posted', [{ path: '/posted', body: 'code=123' }]])
  assert.equal(acting.questions.length, 1)
})

test('a form that can not be filled in as a whole stays as it is', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open(
    given(
      inForm(`<input id="n" name="n"><input id="off" disabled><input id="fixed" readonly><input id="amount" type="number"><input id="box" type="checkbox" disabled>
        <select id="size"><option>s</option><option disabled>m</option><optgroup label="g" disabled><option>l</option></optgroup></select><fieldset disabled><select id="shut"><option>s</option></select></fieldset>
        <button class="two" type="button">1</button><button class="two" type="button">2</button>`) + `<form><button id="other">Other</button><button id="plain" type="button">Plain</button></form><form><input id="alone" type="checkbox"></form>`,
    ),
  )
  const first = { selector: '#n', value: 'Ada' }
  const cases: Array<[object[], boolean | object, number, string, RegExp, number?]> = [
    [[first], { selector: '#other' }, 400, 'bad_request', /another form/],
    [[first], { selector: '#plain' }, 400, 'bad_request', /another form/],
    [[first], { selector: '#none' }, 404, 'element_not_found', /does not have this element/],
    [[first], { selector: '.two' }, 400, 'bad_request', /matches 2 elements/],
    [[first, { selector: '#size', value: 'nope' }], false, 400, 'bad_request', /no such option/, 1],
    [[first, { selector: '#size', value: 'm' }], false, 400, 'bad_request', /option is disabled/, 1],
    [[first, { selector: '#size', value: 'l' }], false, 400, 'bad_request', /option is disabled/, 1],
    [[first, { selector: '#shut', value: 's' }], false, 400, 'bad_request', /disabled/, 1],
    [[first, { selector: '#off', value: 'x' }], true, 400, 'bad_request', /disabled or read only/, 1],
    [[first, { selector: '#fixed', value: 'x' }], true, 400, 'bad_request', /disabled or read only/, 1],
    [[first, { selector: '#box', value: true }], false, 400, 'bad_request', /disabled/, 1],
    [[first, { selector: '#amount', value: '12abc' }], false, 400, 'bad_request', /number/, 1],
  ]
  for (const [fields, submit, status, code, reason, index] of cases) {
    const failure = await acting.formFails(status, code, { fields, submit })
    assert.match(failure.message, reason)
    assert.equal(failure.index, index)
    assert.equal(await valueOf(page, 'n'), '', String(reason))
  }
  await acting.formFails(400, 'bad_request', { fields: [{ selector: '#alone', value: true }], submit: true })
  assert.equal(await page.isChecked('#alone'), false)
  assert.deepEqual([acting.questions, acting.site.posts], [[], []])
})

test('an option in a disabled group is refused at once', async (t) => {
  const acting = await startActing(t)
  await acting.open(given(`<select id="s"><optgroup label="g" disabled><option value="x">X</option></optgroup><option value="y" selected>Y</option><option value="z" label=" Zed "></option></select>`))
  const started = Date.now()
  assert.match((await acting.fails(400, 'bad_request', [{ type: 'select', selector: '#s', value: 'x' }])).message, /option is disabled/)
  assert.ok(Date.now() - started < 2_000)
  // Spaces around a label do not count.
  await acting.act([{ type: 'select', selector: '#s', label: 'Zed' }])
  assert.equal(await valueOf(acting.page, 's'), 'z')
})

test('typing stops when the page goes away and nothing gets into the next one', async (t) => {
  const acting = await startActing(t)
  const next = given('<input id="other" autofocus>')
  const text = 'supersecrettextsupersecrettext'
  for (const origin of [acting.site.url, acting.site.url.replace('127.0.0.1', 'localhost')]) {
    const path = given(`<input id="n"><input id="m"><script>document.getElementById('n').oninput = (event) => { if (event.target.value.length === 3) location = ${JSON.stringify(origin + next)} }</script>`)
    const stopped = async (index: number): Promise<void> => {
      await waitFor('the next page', async () => (await acting.page.locator('#other').count()) === 1)
      await sleep(200)
      assert.equal(await valueOf(acting.page, 'other'), '', `${origin} ${index}`)
    }
    await acting.open(path)
    const { index, results, tabId } = await acting.fails(409, 'page_changed', [type('#m', 'a'), type('#n', text)])
    assert.deepEqual([index, results, tabId], [1, [{ type: 'type' }], acting.tabId])
    await stopped(1)
    await acting.open(path)
    const form = await acting.formFails(409, 'page_changed', { fields: [{ selector: '#n', value: text }] })
    assert.deepEqual([form.index, form.tabId], [0, acting.tabId])
    await stopped(0)
  }
  // The last character may lead to another page, as with a code that sends itself.
  await acting.open(given(`<input id="n"><script>document.getElementById('n').oninput = (event) => { if (event.target.value.length === 3) location = '/' }</script>`))
  assert.equal((await acting.act([type('#n', 'abc')])).title, 'Home')
})

test('typing goes on when the focus moves or only the address changes', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open(
    given(`<input id="a"><input id="b"><input id="c"><script>
      const [a, b, c] = document.querySelectorAll('input')
      a.oninput = () => b.focus()
      b.oninput = () => c.focus()
      c.oninput = () => { history.pushState(null, '', '#' + c.value.length); if (c.value.length === 2) location = '/no-content' }
    </script>`),
  )
  const { results } = await acting.act([type('#a', '123456')])
  assert.deepEqual(results, [{ type: 'type', differs: 'text' }])
  assert.deepEqual([await valueOf(page, 'a'), await valueOf(page, 'b'), await valueOf(page, 'c')], ['1', '2', '3456'])
})

test('a field that does not hold what was typed is reported', async (t) => {
  const acting = await startActing(t)
  const html = inForm(`<input id="short" name="short" maxlength="3"><input id="upper" name="upper"><input id="plain" name="plain" value="one "><textarea id="notes" name="notes">one</textarea><input id="amount" type="number" value="1">`)
  const page = await acting.open(given(`${html}<script>document.getElementById('upper').oninput = (event) => { event.target.value = event.target.value.toUpperCase() }</script>`))
  const { results } = await acting.act([
    type('#short', 'secret-marker'),
    type('#upper', 'ab'),
    type('#plain', 'two', { clear: false }),
    type('#notes', '\r\ntwo\rthree', { clear: false }),
    type('#amount', '.5', { clear: false }),
    type('#amount', '-1.5e2'),
    type('#amount', ''),
    click('#plain'),
  ])
  const same = { type: 'type' }
  assert.deepEqual(results, [{ type: 'type', differs: 'text' }, { type: 'type', differs: 'text' }, same, same, same, same, same, { type: 'click' }])
  assert.equal(await valueOf(page, 'plain'), 'one two')
  for (const text of ['abc', '12abc', '1,5', '1.', '-', ' 1']) {
    assert.match((await acting.fails(400, 'bad_request', [type('#amount', text)])).message, /number/, text)
  }
  assert.deepEqual((await page.evaluate<string>(`document.getElementById('amount').value`)), '')

  const fields = [{ selector: '#plain', value: 'x' }, { selector: '#short', value: 'abcdef' }, { selector: '#upper', value: 'cd' }]
  assert.deepEqual(await acting.form({ fields, submit: true }), { submitted: false, differs: [1, 2], url: page.url(), title: 'Given' })
  assert.deepEqual([acting.questions, acting.site.posts], [[], []])
  assert.deepEqual(await acting.form({ fields: [{ selector: '#plain', value: 'y' }] }), { submitted: false, url: page.url(), title: 'Given' })
})

test('a form counts as sent when its submit reached the page', async (t) => {
  const acting = await startActing(t)
  const fields = [{ selector: '#t', value: 'a' }]
  const field = '<input id="t" name="t">'
  const cases: Array<[string, string, object | true, boolean]> = [
    ['an ordinary button', inForm(field), true, true],
    ['a handler that sends the data itself', `${inForm(field)}<script>document.forms[0].onsubmit = () => false</script>`, true, true],
    ['a click that the page cancels', inForm(field).replace('<button', '<button onclick="return false"'), { selector: '#s' }, false],
    ['a click that the page turns into a link', inForm(field).replace('<button', `<button onclick="location='/';return false"`), { selector: '#s' }, false],
    ['a button that sends nothing', inForm(`${field}<button id="p" type="button">Plain</button>`), { selector: '#p' }, false],
    ['a script of a button', inForm(`${field}<button id="p" type="button" onclick="form.requestSubmit()">Plain</button>`), { selector: '#p' }, true],
    ['Enter', inForm(field).replace(/<button.*<\/button>/, ''), true, true],
    ['a field that is not valid', inForm(`${field}<input required>`), true, false],
    ['another form', inForm(`${field}<button id="p" type="button" onclick="document.forms[1].requestSubmit()">Plain</button>`) + '<form></form>', { selector: '#p' }, false],
  ]
  for (const asks of [true, false]) {
    await setAsks(acting, asks)
    for (const [what, html, submit, submitted] of cases) {
      await t.test(`${what}, ${asks ? 'with' : 'without'} a question`, async () => {
        const [asked, ended] = [acting.questions.length, new AbortController()]
        await acting.open(given(html))
        const call = acting.form({ fields, submit }).finally(() => ended.abort())
        const allowAll = async (): Promise<void> => {
          for (let n = asked; !ended.signal.aborted; ) {
            const question = acting.questions[n]
            if (question) {
              n++
              await acting.answer(question, true)
            }
            await sleep(20)
          }
        }
        const [answer] = await Promise.all([call, allowAll()])
        assert.equal(answer.submitted, submitted)
        assert.equal(acting.questions.length > asked, asks)
      })
    }
  }
})

test('a character that needs Shift is typed with it', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open('/form')
  await acting.act([type('#name', 'Ab! ?+é'), click('#notes'), { type: 'press', key: 'Z' }])
  assert.deepEqual([await valueOf(page, 'name'), await valueOf(page, 'notes')], ['Ab! ?+é', 'Z'])
  const keys = (await eventsOf(page, 'keydown')).map(({ key, shiftKey }) => `${shiftKey ? '^' : ''}${key}`)
  assert.equal(keys.join(' '), '^Shift ^A b ^Shift ^!   ^Shift ^? ^Shift ^+ ^Shift ^Z')
})

/** What the browser library keeps until someone gives it back. */
function heldFor(page: Page): string[] {
  const { _connection: connection } = page as unknown as { _connection: { _objects: Map<string, { _type: string }> } }
  return [...connection._objects.values()].map(({ _type }) => _type).filter((kind) => /Handle|CDPSession/.test(kind))
}

test('a call leaves nothing behind in the browser library', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open('/submit/kinds')
  const count = (): number => ['dialog', 'download', 'request', 'requestfailed', 'framenavigated', 'filechooser', 'close'].reduce((sum, name) => sum + (page as unknown as EventEmitter).listenerCount(name), 0)
  const call = async (): Promise<void> => {
    const ref = await acting.ref('textbox', 'Name')
    await acting.act([type('#name', 'a'), { type: 'type', ref, text: 'b' }, { type: 'select', selector: '#size', value: 'm' }, { type: 'scroll', dy: 10 }])
    await acting.form({ fields: [{ selector: '#agree', value: true }, { selector: '#notes', value: 'n' }] })
    await acting.fails(404, 'element_not_found', [click('#agree'), click('#none')])
  }
  const before = [heldFor(page), count()]
  await call()
  // Also what an ended call gives back a moment later.
  await acting.content()
  assert.deepEqual([heldFor(page), count()], before)
  for (let n = 0; n < 9; n++) await call()
  await acting.content()
  assert.deepEqual([heldFor(page), count()], before)
})

test('a field that gives the focus away gets no text', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open(given(`<input id="n" onfocus="this.blur()"><script>addEventListener('keydown', () => { document.title = 'typed' })</script>`))
  assert.match((await acting.fails(400, 'bad_request', [type('#n', 'abc')])).message, /does not take the focus/)
  assert.deepEqual([await page.title(), await valueOf(page, 'n')], ['Given', ''])
})

test('a check box that does not change is an error', async (t) => {
  const acting = await startActing(t)
  await acting.open(given('<input id="box" type="checkbox" onclick="return false">'))
  assert.match((await acting.formFails(400, 'bad_request', { fields: [{ selector: '#box', value: true }] })).message, /did not take the value/)
})

test('a link over two lines is clicked in its larger part', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open(given('<p style="width:400px;font:20px monospace"><a id="l" href="#x">a long first line of this link in b</a></p>'))
  const parts = await page.evaluate<Array<{ top: number; bottom: number; width: number }>>(`[...document.getElementById('l').getClientRects()].map(({ top, bottom, width }) => ({ top, bottom, width }))`)
  assert.ok(parts.length === 2 && (parts[0]?.width ?? 0) > 3 * (parts[1]?.width ?? 0), JSON.stringify(parts))
  await page.evaluate(`addEventListener('mousedown', (event) => { document.title = String(event.clientY) })`)
  await acting.act([click('#l')])
  const y = Number(await page.title())
  assert.ok(y > (parts[0]?.top ?? 0) && y < (parts[0]?.bottom ?? 0), `${y} ${JSON.stringify(parts)}`)
})
