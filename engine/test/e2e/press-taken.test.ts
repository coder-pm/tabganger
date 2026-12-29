import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Acting } from '../helpers/acting.ts'
import { startActing } from '../helpers/acting.ts'
import { bodies, brief, click, page, press, run, type } from '../helpers/presses.ts'

const POST = '<button id="post">Post</button><button id="next">Next</button>'
/** Its script takes each key out of the field and keeps it. */
const EACH_KEY = page(`<textarea id="keys"></textarea>${POST}`, `
  let kept = ''
  by('keys').oninput = () => { kept += by('keys').value; by('keys').value = '' }
  by('post').onclick = () => { post(kept); kept = '' }`)
/** Its script takes the text after each space. */
const EACH_WORD = page(`<textarea id="keys"></textarea>${POST}`, `
  let kept = ''
  by('keys').oninput = () => { if (by('keys').value.endsWith(' ')) { kept += by('keys').value; by('keys').value = '' } }
  by('post').onclick = () => { post(kept + by('keys').value); kept = by('keys').value = '' }`)

type DatePart = 'day' | 'month' | 'year'
/** What a date field holds after 1, 2 and 3 in its parts from left to right. */
const DATE_ORDERS: Record<string, DatePart[]> = {
  '0003-01-02': ['month', 'day', 'year'],
  '0003-02-01': ['day', 'month', 'year'],
  '0001-02-03': ['year', 'month', 'day'],
}

/** The order of the parts of a date field. It follows the language of the browser. */
async function dateOrder(acting: Acting): Promise<DatePart[]> {
  const tab = await acting.openNext(page('<input id="keys" type="date">'))
  await run(acting, [click('#keys'), press('ArrowLeft'), press('ArrowLeft'), press('1'), press('ArrowRight'), press('2'), press('ArrowRight'), press('3')])
  const value = await tab.evaluate<string>(`document.getElementById('keys').value`)
  const order = DATE_ORDERS[value]
  assert.ok(order, `no order of a date is known that gives "${value}"`)
  return order
}

/** The keys for 25 December 2026 from the first part on. */
function dateKeys(order: DatePart[]): object[] {
  const digits = { day: '25', month: '12', year: '2026' }
  // The day and the month move the focus on after their second digit. The year does not.
  return order.flatMap((part, n) => [...digits[part], ...(part === 'year' && n < order.length - 1 ? ['ArrowRight'] : [])]).map(press)
}

test('a text that the page took still counts after the engine typed nothing into its field', async (t) => {
  const acting = await startActing(t)
  for (const [what, text, sent] of [
    ['an empty text', '', 'hello'],
    ['a space', ' ', 'hello '],
  ] as const) {
    await t.test(what, async () => {
      const posts = acting.site.posts.length
      await acting.openNext(EACH_KEY)
      const questions = await run(acting, [type('#keys', 'hello'), type('#keys', text), click('#post'), type('#keys', text), click('#next')], [true])
      assert.deepEqual(questions[0]?.fields.map(brief), [{ value: undefined, byAgent: true, taken: true }])
      assert.deepEqual(bodies(acting).slice(posts), [sent])
    })
  }
})

test('a field that holds a text again is still shown as one whose text the page took', async (t) => {
  const acting = await startActing(t)
  await acting.open(page(`<input id="keys">${POST}`, `by('keys').oninput = () => { if (by('keys').value.startsWith('/')) by('keys').value = '' }`))
  const [question] = await run(acting, [type('#keys', '/'), type('#keys', 'hello'), click('#post')], [false], 403)
  assert.deepEqual(question?.fields.map(brief), [{ value: 'hello', byAgent: true, taken: true }])
  await t.test('also when another text was typed before', async () => {
    await acting.openNext(EACH_WORD)
    const [question] = await run(acting, [type('#keys', 'some words '), type('#keys', 'ok'), click('#post'), click('#next')], [true])
    assert.deepEqual(question?.fields.map(brief), [{ value: 'ok', byAgent: true, taken: true }])
    assert.deepEqual(bodies(acting), ['some words ok'])
  })
})

test('a text that is written key by key counts when the page takes each key', async (t) => {
  const acting = await startActing(t)
  await acting.open(EACH_KEY)
  const [question] = await run(acting, [click('#keys'), press('o'), press('k'), click('#post'), click('#next')], [true])
  assert.deepEqual(question?.fields.map(brief), [{ value: undefined, byAgent: true, taken: true }])
  assert.deepEqual(bodies(acting), ['ok'])
  // A key that writes nothing leaves nothing behind.
  await acting.openNext(EACH_KEY)
  await run(acting, [click('#keys'), press('Backspace'), press('Space'), press('Tab'), click('#keys'), press('ArrowLeft'), click('#post')])
})

test('the question says when the page took a part of the text', async (t) => {
  const acting = await startActing(t)
  const left = { value: 'nice', byAgent: true, taken: true }
  await acting.open(EACH_WORD)
  const [question] = await run(acting, [type('#keys', 'some words then nice'), click('#post'), click('#next')], [true])
  assert.deepEqual(question?.fields.map(brief), [left])
  assert.deepEqual(bodies(acting), ['some words then nice'])
  for (const [what, more, value] of [
    ['a key', press('End'), 'nice'],
    ['a text at the end', { ...type('#keys', 'ly'), clear: false }, 'nicely'],
    ['an empty text', type('#keys', ''), undefined],
  ] as const) {
    await t.test(`also after ${what}`, async () => {
      await acting.openNext(EACH_WORD)
      const [question] = await run(acting, [type('#keys', 'some words then nice'), more, click('#post')], [false], 403)
      assert.deepEqual(question?.fields.map(brief), [{ ...left, value }])
    })
  }
})

test('a page that only writes the text in another way has not taken a part of it', async (t) => {
  const acting = await startActing(t)
  await acting.open(page(`<input id="keys">${POST}`, `by('keys').oninput = () => { by('keys').value = by('keys').value.toUpperCase().replaceAll(' ', '') }`))
  const [question] = await run(acting, [type('#keys', 'one two'), click('#post')], [false], 403)
  assert.deepEqual(question?.fields.map(brief), [{ value: 'ONETWO', byAgent: true }])
})

test('a text whose field makes room for another field with a text is not forgotten', async (t) => {
  const acting = await startActing(t)
  for (const [what, other, isShown] of [
    ['a search', '<input id="other" type="search" value="draft">', false],
    ['a title', '<input id="other" value="draft">', true],
  ] as const) {
    await t.test(what, async () => {
      const posts = acting.site.posts.length
      await acting.openNext(page(`${other}<textarea id="keys"></textarea>${POST}`, `
        let kept
        by('keys').oninput = () => { kept = by('keys').value; if (kept === 'hello') { by('keys').remove(); by('other').focus() } }
        by('post').onclick = () => post(kept)`))
      const [question] = await run(acting, [type('#keys', 'hello'), click('#post')], [true])
      assert.deepEqual(question?.fields.map(brief), [...(isShown ? [{ value: 'draft', byAgent: true }] : []), { value: 'hello', byAgent: true, gone: true }])
      assert.deepEqual(bodies(acting).slice(posts), ['hello'])
    })
  }
})

test('a bar asks when a text that is gone may have been before it', async (t) => {
  const acting = await startActing(t)
  await acting.open(page(`<div id="box"><textarea id="keys"></textarea><button id="show" aria-expanded="false">Preview</button></div><div role="toolbar"><button id="post">Post</button></div><textarea>draft</textarea>`, `
    let kept
    by('show').onclick = () => { kept = by('keys').value; by('box').remove() }
    by('post').onclick = () => post(kept)`))
  const [question] = await run(acting, [type('#keys', 'hello'), click('#show'), click('#post')], [false], 403)
  assert.deepEqual(question?.fields.map(brief), [{ value: 'draft' }, { value: 'hello', byAgent: true, gone: true }])
})

const TAKEN = { value: undefined, byAgent: true, taken: true }
const wait = (ms: number): object => ({ type: 'wait', ms })
/** Its script moves the text out at one key. */
const atKey = (key: string, field = '<textarea id="keys"></textarea>'): string =>
  page(`${field}${POST}`, `
    let kept = ''
    by('keys').onkeydown = (event) => { if (event.key === '${key}') { kept = by('keys').value; by('keys').value = '' } }
    by('post').onclick = () => post(kept)`)
/** Its script keeps the text itself and empties the field at each key that is not plain typing. */
const OWN_TEXT = page(`<textarea id="keys"></textarea>${POST}`, `
  let [kept, last] = ['', '']
  by('keys').oninput = () => { kept += by('keys').value.slice(last.length); last = by('keys').value }
  by('keys').onkeydown = (event) => {
    if (event.key.length === 1 && !event.ctrlKey && !event.metaKey) return
    if (event.key === 'Backspace') { event.preventDefault(); kept = kept.slice(0, -1) }
    last = by('keys').value = ''
  }
  by('post').onclick = () => post(kept)`)

test('a text counts when the page takes it at a key that is pressed', async (t) => {
  const acting = await startActing(t)
  for (const [key, name] of [['Space', ' '], ['Tab', 'Tab'], ['Escape', 'Escape'], ['ArrowUp', 'ArrowUp']] as const) {
    await t.test(key, async () => {
      const posts = acting.site.posts.length
      await acting.openNext(atKey(name))
      const [question] = await run(acting, [type('#keys', 'hello'), press(key), click('#post')], [true])
      assert.deepEqual(question?.fields.map(({ value, ...field }) => brief({ ...field, value: value?.trim() || undefined })), [TAKEN])
      assert.deepEqual(bodies(acting).slice(posts), ['hello'])
    })
  }
  await t.test('a space between two keys', async () => {
    await acting.openNext(EACH_WORD)
    const [question] = await run(acting, [click('#keys'), press('a'), press('b'), press('Space'), press('c'), click('#post')], [false], 403)
    assert.deepEqual(question?.fields.map(brief), [{ ...TAKEN, value: 'c' }])
  })
  await t.test('Tab over a text that is selected', async () => {
    await acting.openNext(atKey('Tab'))
    const [question] = await run(acting, [type('#keys', 'hello'), press('Control+A'), press('Tab'), click('#post')], [false], 403)
    assert.deepEqual(question?.fields.map(brief), [TAKEN])
  })
  await t.test('a draft that the agent did not write', async () => {
    await acting.openNext(page(`<textarea id="keys">draft</textarea>${POST}`, `by('keys').onblur = () => { by('keys').value = '' }`))
    const [question] = await run(acting, [click('#keys'), press('Tab'), click('#post')], [false], 403)
    assert.deepEqual(question?.fields.map(brief), [{ value: undefined, taken: true }])
  })
})

test('a text that the engine takes out of a field with a key is not missing', async (t) => {
  const acting = await startActing(t)
  const field = page(`<textarea id="keys"></textarea>${POST}`)
  await t.test('all of it', async () => {
    await acting.openNext(field)
    await run(acting, [type('#keys', 'ok'), press('Backspace'), press('Backspace'), click('#post')])
    await run(acting, [type('#keys', 'hello'), press('Control+A'), press('Delete'), click('#post')])
  })
  await t.test('a selected text that a character replaces', async () => {
    const [question] = await run(acting, [type('#keys', 'hello'), press('Control+A'), press('k'), click('#post')], [false], 403)
    assert.deepEqual(question?.fields.map(brief), [{ value: 'k', byAgent: true }])
  })
  await t.test('a date and a number that are not complete', async () => {
    const keys = dateKeys(await dateOrder(acting))
    await acting.openNext(page(`<input id="date" type="date"><input id="number" type="number">${POST}`))
    const [question] = await run(acting, [click('#number'), press('1'), press('0'), press('ArrowDown'), press('e'), press('1'), { type: 'click', selector: '#date' }, press('ArrowLeft'), press('ArrowLeft'), ...keys, click('#post')], [false], 403)
    assert.deepEqual(question?.fields.map(brief), [{ value: '2026-12-25', byAgent: true }, { value: '9e1', byAgent: true }])
  })
})

test('a text counts when the page takes more than Backspace or Delete can remove', async (t) => {
  const acting = await startActing(t)
  const keys = [...'hellox'].map(press)
  const draft = '<textarea id="keys">draft</textarea>'
  const leaves = page(`<textarea id="keys"></textarea>${POST}`, `
    let kept = ''
    by('keys').oninput = ({ inputType }) => { if (inputType === 'deleteContentBackward') { kept = by('keys').value.slice(0, -1); by('keys').value = by('keys').value.slice(-1) } }
    by('post').onclick = () => post(kept + by('keys').value)`)
  for (const [what, path, actions, field, sent] of [
    ['an editor that keeps the text itself', OWN_TEXT, [type('#keys', 'hellox'), press('Backspace')], TAKEN, 'hello'],
    ['the same after single keys', OWN_TEXT, [click('#keys'), ...keys, press('Backspace')], TAKEN, 'hello'],
    ['the same before another key', OWN_TEXT, [type('#keys', 'hellox'), press('Backspace'), press('y')], { ...TAKEN, value: 'y' }, 'helloy'],
    ['the same before a text that is empty', OWN_TEXT, [type('#keys', 'hellox'), type('#keys', '')], TAKEN, 'hello'],
    ['the same when the engine empties the field after that', OWN_TEXT, [type('#keys', 'hellox'), press('Backspace'), press('y'), press('Backspace')], TAKEN, 'hello'],
    ['a page that takes it at Backspace', atKey('Backspace'), [type('#keys', 'hello'), press('Backspace')], TAKEN, 'hello'],
    ['a page that takes it at Delete', atKey('Delete'), [type('#keys', 'hello'), press('Delete')], TAKEN, 'hello'],
    ['one letter that Delete does not reach', atKey('Delete'), [click('#keys'), press('k'), press('Delete')], TAKEN, 'k'],
    ['a letter before an emoji', atKey('Backspace'), [type('#keys', 'a \u{1F44D}'), press('Backspace')], TAKEN, 'a \u{1F44D}'],
    ['a draft of the user', atKey('Backspace', draft), [click('#keys'), press('Backspace')], TAKEN, 'draft'],
    ['a page that leaves one letter', leaves, [type('#keys', 'hello'), press('Backspace')], { ...TAKEN, value: 'l' }, 'hell'],
  ] as const) {
    await t.test(what, async () => {
      const posts = acting.site.posts.length
      await acting.openNext(path)
      const [question] = await run(acting, [...actions, click('#post')], [true])
      assert.deepEqual(question?.fields.map(brief), [field])
      assert.deepEqual(bodies(acting).slice(posts), [sent])
    })
  }
  await t.test('an editable element', async () => {
    await acting.openNext(page(`<div id="keys" contenteditable></div>${POST}`, `by('keys').onkeydown = ({ key }) => { if (key === 'Backspace') by('keys').textContent = '' }`))
    const [question] = await run(acting, [type('#keys', 'hello'), press('Backspace'), click('#post')], [false], 403)
    assert.deepEqual(question?.fields.map(brief), [TAKEN])
  })
  await t.test('a text that the page takes when the engine selects it', async () => {
    for (const second of ['', 'ok']) {
      const posts = acting.site.posts.length
      await acting.openNext(page(`<textarea id="keys"></textarea>${POST}`, `
        let kept = ''
        by('keys').onkeydown = ({ key }) => { if (['Control', 'Meta'].includes(key)) { kept = by('keys').value; by('keys').value = '' } }
        by('post').onclick = () => post(kept)`))
      const [question] = await run(acting, [type('#keys', 'hello'), type('#keys', second), click('#post')], [true])
      assert.deepEqual(question?.fields.map(brief), [{ ...TAKEN, value: second || undefined }])
      assert.deepEqual(bodies(acting).slice(posts), ['hello'])
    }
  })
})

test('a text that Backspace or Delete can remove is not missing', async (t) => {
  const acting = await startActing(t)
  const field = (html: string): string => page(html + POST)
  const area = field('<textarea id="keys"></textarea>')
  const editor = field('<div id="keys" contenteditable></div>')
  const FAMILY = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}'
  const all = [press('Control+A'), press('Backspace')]
  const date = dateKeys(await dateOrder(acting))
  for (const [what, path, actions] of [
    ['one character', area, [click('#keys'), press('k'), press('Backspace')]],
    ['one in front of the cursor', area, [click('#keys'), press('k'), press('Home'), press('Delete')]],
    ['a selection', area, [type('#keys', 'hello'), ...all]],
    ['a text that is replaced by an empty one', area, [type('#keys', 'hello'), type('#keys', '')]],
    ['a joined emoji', area, [type('#keys', FAMILY), press('Backspace')]],
    ['one character of an editor', editor, [click('#keys'), press('k'), press('Backspace')]],
    ['a selection in an editor', editor, [type('#keys', 'one\n\n\ntwo'), ...all]],
    ['a joined emoji in an editor', editor, [type('#keys', FAMILY), press('Backspace')]],
    ['one digit of a number', field('<input id="keys" type="number">'), [type('#keys', '5'), press('Backspace')]],
    ['a number', field('<input id="keys" type="number">'), [type('#keys', '512'), ...all]],
    ['the sign that is left of a number', field('<input id="keys" type="number">'), [type('#keys', '-5'), press('Backspace'), press('Backspace')]],
    ['a date part by part', field('<input id="keys" type="date">'), [click('#keys'), press('ArrowLeft'), press('ArrowLeft'), ...date, press('Backspace'), press('ArrowLeft'), press('Backspace'), press('ArrowLeft'), press('Backspace')]],
    ['one character of an address', field('<input id="keys" type="email">'), [click('#keys'), press('k'), press('Backspace')]],
    ['an address', field('<input id="keys" type="email">'), [type('#keys', 'a@example.com'), ...all]],
    ['a password', field('<input id="keys" type="password">'), [type('#keys', 'hello'), ...all]],
  ] as const) {
    await t.test(what, async () => {
      await acting.openNext(path)
      await run(acting, [...actions, click('#post')])
    })
  }
  await t.test('and the rest of it is shown without a mark', async () => {
    for (const path of [area, editor]) {
      await acting.openNext(path)
      const [question] = await run(acting, [type('#keys', 'hello'), press('Backspace'), press('ArrowLeft'), press('Delete'), press('Backspace'), click('#post')], [false], 403)
      assert.deepEqual(question?.fields.map(brief), [{ value: 'he', byAgent: true }])
    }
  })
  await t.test('in a shadow root', async () => {
    for (const html of ['<textarea></textarea>', '<input type="number">', '<input type="email">', '<div contenteditable></div>']) {
      await acting.openNext(page(`<div id="host"></div>${POST}`, `by('host').attachShadow({ mode: 'open' }).innerHTML = '${html}'; by('host').shadowRoot.firstChild.focus()`))
      await run(acting, [press('4'), press('2'), ...all, click('#post')])
    }
  })
})

test('a number or a date that is not complete still counts', async (t) => {
  const acting = await startActing(t)
  /** Its script keeps the last value that the field had. */
  const keeps = (kind: string): string => page(`<input id="keys" type="${kind}">${POST}`, `
    let kept
    by('keys').oninput = () => { if (by('keys').value) kept = by('keys').value }
    by('post').onclick = () => post(kept)`)
  const order = await dateOrder(acting)
  const date = [click('#keys'), press('ArrowLeft'), press('ArrowLeft'), ...dateKeys(order)]
  // The last key leaves the focus in the last part.
  const toMonth = order.slice(order.indexOf('month') + 1).map(() => press('ArrowLeft'))
  for (const [what, kind, actions, sent] of [
    ['a letter after a number', 'number', [type('#keys', '512'), press('e')], '512'],
    ['the same before Tab', 'number', [type('#keys', '512'), press('e'), press('Tab')], '512'],
    ['a minus after a number', 'number', [click('#keys'), press('5'), press('-')], '5'],
    ['another month', 'date', [...date, ...toMonth, press('0')], '2026-01-25'],
    ['a part that is removed', 'date', [...date, press('Backspace')], '2026-12-25'],
  ] as const) {
    await t.test(what, async () => {
      const posts = acting.site.posts.length
      await acting.openNext(keeps(kind))
      const [question] = await run(acting, [...actions, click('#post')], [true])
      assert.deepEqual(question?.fields.map(brief), [{ value: '', byAgent: true }])
      assert.deepEqual(bodies(acting).slice(posts), [sent])
    })
  }
})

test('a text that an arrow key puts into the field is not a part of another one', async (t) => {
  const acting = await startActing(t)
  await t.test('suggestions', async () => {
    await acting.openNext(page(`<input id="keys" role="combobox">${POST}`, `
      const names = ['Frankfurt am Main', 'Frankfurt Oder']
      by('keys').onkeydown = (event) => { if (event.key === 'ArrowDown') { event.preventDefault(); by('keys').value = names.shift() } }`))
    const [question] = await run(acting, [type('#keys', 'Fra'), press('ArrowDown'), press('ArrowDown'), click('#post')], [false], 403)
    assert.deepEqual(question?.fields.map(brief), [{ value: 'Frankfurt Oder', byAgent: true }])
  })
  await t.test('a stepper', async () => {
    await acting.openNext(page(`<input id="keys" role="spinbutton">${POST}`, `by('keys').onkeydown = ({ key }) => { if (key === 'ArrowDown') by('keys').value -= 1 }`))
    const [question] = await run(acting, [type('#keys', '10'), press('ArrowDown'), click('#post')], [false], 403)
    assert.deepEqual(question?.fields.map(brief), [{ value: '9', byAgent: true }])
  })
})

test('a field that only has the letters of a text in it does not stand for it', async (t) => {
  const acting = await startActing(t)
  const code = page(`<input id="other" type="search" value="order 4711"><input id="keys">${POST}`, `
    let kept
    by('keys').oninput = () => { kept = by('keys').value; if (kept === '4711') { by('keys').remove(); by('other').focus() } }
    by('post').onclick = () => post(kept)`)
  for (const [what, actions] of [
    ['single keys', [click('#keys'), ...[...'4711'].map(press)]],
    ['a type', [type('#keys', '4711')]],
  ] as const) {
    await t.test(what, async () => {
      const posts = acting.site.posts.length
      await acting.openNext(code)
      const [question] = await run(acting, [...actions, click('#post')], [true])
      assert.deepEqual(question?.fields.map(brief), [{ value: '4711', byAgent: true, gone: true }])
      assert.deepEqual(bodies(acting).slice(posts), ['4711'])
    })
  }
})

test('a text that an allowed press listed may leave its field at a key that writes nothing', async (t) => {
  const acting = await startActing(t)
  await acting.open(page(`<textarea id="keys"></textarea>${POST}`, `by('keys').onkeydown = ({ key }) => { if (key === 'Escape') by('keys').value = '' }`))
  const [question] = await run(acting, [type('#keys', 'one'), click('#post'), click('#keys'), press('Escape'), click('#next')], [true])
  assert.deepEqual(question?.fields.map(brief), [{ value: 'one', byAgent: true }])
})

test('a field that is gone stops counting after an allowed press that showed it as gone', async (t) => {
  const acting = await startActing(t)
  const cancel = page(`<div id="box"><textarea id="keys"></textarea><button id="cancel">Cancel</button></div><label><input type="checkbox"> <span id="help">Help</span></label>${POST}`, `
    const box = by('box')
    by('cancel').onclick = () => box.remove()
    by('next').ondblclick = () => document.body.append(box)`)
  const [here, gone] = [{ value: 'one', byAgent: true }, { value: 'one', byAgent: true, gone: true }]
  const shown = (questions: Awaited<ReturnType<typeof run>>): object[][] => questions.map(({ fields }) => fields.map(brief))
  await t.test('an editor with Cancel', async () => {
    await acting.openNext(cancel)
    const questions = await run(acting, [type('#keys', 'one'), click('#cancel'), click('#next'), click('#help'), click('#post')], [true, true])
    assert.deepEqual(shown(questions), [[here], [gone]])
  })
  await t.test('and counts after a press that was not allowed', async () => {
    await acting.openNext(cancel)
    await run(acting, [type('#keys', 'one'), click('#cancel'), click('#next')], [true, false], 403)
    assert.deepEqual(shown(await run(acting, [click('#help')], [false], 403)), [[gone]])
  })
  await t.test('and counts again when the page puts it back', async () => {
    const tab = await acting.openNext(cancel.replace(encodeURIComponent('<textarea id="keys"></textarea>'), encodeURIComponent('<input id="keys">')))
    await run(acting, [type('#keys', 'one'), click('#cancel'), click('#next'), click('#post')], [true, true])
    await tab.evaluate(`document.getElementById('next').dispatchEvent(new Event('dblclick'))`)
    assert.deepEqual(shown(await run(acting, [click('#post')], [false], 403)), [[here]])
  })
  for (const [what, script] of [
    ['at once', `by('box').remove()`],
    ['a moment later', `setTimeout(() => by('box').remove(), 300)`],
  ] as const) {
    await t.test(`and at once when the page empties it at an allowed Enter and removes it ${what}`, async () => {
      await acting.openNext(page(`<div id="box"><input id="keys"></div>${POST}`, `by('keys').onkeydown = ({ key }) => { if (key === 'Enter') { by('keys').value = ''; ${script} } }`))
      const questions = await run(acting, [type('#keys', 'one'), press('Enter'), wait(500), click('#next'), click('#post')], [true])
      assert.deepEqual(shown(questions), [[here]])
    })
  }
})

test('a key counts for the field that had the focus before it', async (t) => {
  const acting = await startActing(t)
  await t.test('the page takes the focus away', async () => {
    await acting.openNext(page(`<input id="key">${POST}`, `by('key').oninput = () => by('key').blur()`))
    const [question] = await run(acting, [click('#key'), press('y'), click('#key'), press('e'), click('#key'), press('s'), click('#post')], [false], 403)
    assert.deepEqual(question?.fields.map(brief), [{ value: 'yes', byAgent: true }])
  })
  for (const event of ['input', 'keydown']) {
    await t.test(`the page removes the field at ${event}`, async () => {
      await acting.openNext(page(`<input id="key">${POST}`, `by('key').on${event} = () => by('key').remove()`))
      const [question] = await run(acting, [click('#key'), press('y'), click('#post')], [false], 403)
      assert.deepEqual(question?.fields.map(brief), [{ value: 'y', byAgent: true, gone: true }])
    })
  }
  await t.test('the page puts another field in its place', async () => {
    await acting.openNext(page(`<div id="box"><input id="key"></div>${POST}`, `by('key').oninput = () => { const { value } = by('key'); by('box').innerHTML = '<input id="other">'; by('other').value = value; by('other').focus() }`))
    const [question] = await run(acting, [click('#key'), press('y'), click('#post')], [false], 403)
    assert.deepEqual(question?.fields.map(brief), [{ value: 'y', byAgent: true }])
  })
})

test('a field that the page empties later counts', async (t) => {
  const acting = await startActing(t)
  const later = (ms: number): string => page(`<textarea id="keys"></textarea>${POST}`, `
    let [kept, timer] = ['']
    by('keys').oninput = () => { clearTimeout(timer); timer = setTimeout(() => { kept += by('keys').value; by('keys').value = '' }, ${ms}) }
    by('post').onclick = () => post(kept)`)
  for (const ms of [20, 100, 300]) {
    await t.test(`after ${ms} ms`, async () => {
      const posts = acting.site.posts.length
      await acting.openNext(later(ms))
      const [question] = await run(acting, [type('#keys', 'hello'), wait(ms + 100), click('#post')], [true])
      assert.deepEqual(question?.fields.map(brief), [TAKEN])
      assert.deepEqual(bodies(acting).slice(posts), ['hello'])
    })
  }
  await t.test('before another text is typed', async () => {
    for (const second of [[type('#keys', 'ok')], [click('#keys'), press('o'), press('k')]]) {
      // The page empties the field a moment after the last key and says so. The other text comes only then.
      await acting.openNext(page(`<textarea id="keys"></textarea>${POST}`, `by('keys').oninput = () => {
        if (by('keys').value === 'some words') setTimeout(() => { by('keys').value = ''; document.body.insertAdjacentHTML('beforeend', '<p id="emptied">Emptied</p>') }, 300)
      }`))
      const [question] = await run(acting, [type('#keys', 'some words'), { type: 'wait', selector: '#emptied' }, ...second, click('#post')], [false], 403)
      assert.deepEqual(question?.fields.map(brief), [{ ...TAKEN, value: 'ok' }])
    }
  })
  await t.test('at a click that does not ask', async () => {
    await acting.openNext(page(`<div role="tablist"><button id="show" role="tab">Preview</button></div><textarea id="keys"></textarea><p id="shown"></p>${POST}`, `by('show').onclick = () => { by('shown').textContent = by('keys').value; by('keys').value = '' }`))
    const [question] = await run(acting, [type('#keys', 'hello'), click('#show'), click('#post')], [false], 403)
    assert.deepEqual(question?.fields.map(brief), [TAKEN])
  })
  await t.test('while the engine types into another one', async () => {
    const back = page(`<input id="first"><input id="second">${POST}`, `by('second').oninput = () => { by('first').value = ''; by('second').remove(); by('first').focus() }`)
    const second = { value: 'k', byAgent: true, gone: true }
    await acting.openNext(back)
    const [question] = await run(acting, [type('#first', 'hello'), type('#second', 'k'), click('#post')], [false], 403)
    assert.deepEqual(question?.fields.map(brief), [TAKEN, second])
    // An allowed press has listed the text.
    await acting.openNext(back)
    const questions = await run(acting, [type('#first', 'hello'), click('#next'), type('#second', 'k'), click('#post')], [true, true])
    assert.deepEqual(questions[1]?.fields.map(brief), [second])
  })
  await t.test('when it loses the focus', async () => {
    await acting.openNext(page(`<input id="to"><span id="chip"></span><textarea id="body"></textarea>${POST}`, `by('to').onblur = () => { if (by('to').value) by('chip').textContent = by('to').value; by('to').value = '' }`))
    const [question] = await run(acting, [type('#to', 'a@example.com'), type('#body', 'hi'), click('#post')], [false], 403)
    assert.deepEqual(question?.fields.map(brief), [TAKEN, { value: 'hi', byAgent: true }])
  })
})

test('a field that the page puts in the place of another one takes over only what it holds', async (t) => {
  const acting = await startActing(t)
  await acting.open(page(`<div id="box"><textarea id="keys"></textarea></div>${POST}`, `
    let kept = ''
    by('keys').oninput = () => { if (by('keys').value.endsWith('more')) { kept = 'first '; by('box').innerHTML = '<textarea id="new">more</textarea>'; by('new').focus() } }
    by('post').onclick = () => post(kept + by('new').value)`))
  const [question] = await run(acting, [type('#keys', 'first '), { ...type('#keys', 'more'), clear: false }, click('#post')], [true])
  assert.deepEqual(question?.fields.map(brief), [{ value: 'more', byAgent: true }, { value: 'first more', byAgent: true, gone: true }])
  assert.deepEqual(bodies(acting), ['first more'])
})

test('a field that takes only a few characters has lost none', async (t) => {
  const acting = await startActing(t)
  await acting.open(page(`<input id="keys" maxlength="5">${POST}`))
  const [question] = await run(acting, [type('#keys', 'abcdefgh'), press('i'), click('#post')], [false], 403)
  assert.deepEqual(question?.fields.map(brief), [{ value: 'abcde', byAgent: true }])
})

test('a typing that does not come to its end leaves its field counting', async (t) => {
  await t.test('a call that is closed', async (t) => {
    const acting = await startActing(t, { pace: 1 })
    await acting.open(EACH_KEY)
    const closing = new AbortController()
    const call = acting.agent.call('POST', `/tabs/${acting.tabId}/actions`, { body: { actions: [type('#keys', 'hello there '.repeat(20))] }, signal: closing.signal })
    setTimeout(() => closing.abort(), 2_000)
    await assert.rejects(call)
    const [question] = await run(acting, [click('#post')], [false], 403)
    assert.deepEqual(question?.fields.map(brief), [TAKEN])
  })
  const acting = await startActing(t)
  for (const [what, address] of [['an answer without a page', '/no-content'], ['a download', '/files/report.txt']] as const) {
    await t.test(what, async () => {
      await acting.openNext(page(`<textarea id="keys"></textarea>${POST}`, `
        let kept = ''
        by('keys').oninput = () => { kept += by('keys').value; by('keys').value = ''; if (kept === 'hello') location.href = '${address}' }`))
      const [question] = await run(acting, [type('#keys', 'hello'), click('#post')], [false], 403)
      assert.deepEqual(question?.fields.map(brief), [TAKEN])
    })
  }
})

test('a chat box that is emptied or goes after an allowed Enter does not ask again', async (t) => {
  const acting = await startActing(t)
  for (const [what, script] of [
    ['emptied at once', `post(by('keys').value); by('keys').value = ''`],
    ['emptied a moment later', `post(by('keys').value); setTimeout(() => { by('keys').value = '' }, 200)`],
    ['removed a moment later', `post(by('keys').value); setTimeout(() => by('keys').remove(), 200)`],
  ] as const) {
    await t.test(what, async () => {
      await acting.openNext(page(`<textarea id="keys"></textarea>${POST}`, `by('keys').onkeydown = (event) => { if (event.key !== 'Enter') return; event.preventDefault(); ${script} }`))
      const [question] = await run(acting, [type('#keys', 'hello'), press('Enter'), wait(400), click('#next')], [true])
      assert.deepEqual(question?.fields.map(brief), [{ value: 'hello', byAgent: true }])
    })
  }
})
