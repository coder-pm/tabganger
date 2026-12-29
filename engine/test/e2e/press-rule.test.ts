import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Acting } from '../helpers/acting.ts'
import { startActing } from '../helpers/acting.ts'
import type { Page } from '../helpers/user.ts'
import { waitFor } from '../helpers/wait.ts'
import { given } from '../site/server.ts'

const click = (selector: string): object => ({ type: 'click', selector })
const AREA = '<textarea id="area" aria-label="Area">a draft</textarea>'

/** Does the action and denies the question. Returns whether there was one. */
async function asks(acting: Acting, action: object): Promise<boolean> {
  const asked = acting.questions.length
  let isOver = false
  const call = acting.agent.call('POST', `/tabs/${acting.tabId}/actions`, { body: { actions: [action] } }).finally(() => (isOver = true))
  await waitFor('a question or the end', () => isOver || acting.questions.length > asked)
  const question = acting.questions[asked]
  if (question) await acting.answer(question, false)
  assert.equal((await call).status, question ? 403 : 200, JSON.stringify((await call).body))
  return question !== undefined
}

/** The control has the id "x". */
const RULE: Array<[what: string, html: string, asks: boolean]> = [
  ['a text input', `${AREA}<input id="x">`, false],
  ['a text area', `${AREA}<textarea id="x"></textarea>`, false],
  ['a select', `${AREA}<select id="x"><option>One</option></select>`, false],
  ['an editable element', `${AREA}<div id="x" contenteditable>Text</div>`, false],
  ['a link in an editable element', `${AREA}<div contenteditable><a id="x" href="#">Text</a></div>`, false],
  ['a check box', `${AREA}<input id="x" type="checkbox">`, false],
  ['a radio button', `${AREA}<input id="x" type="radio">`, false],
  ['a label of a check box', `${AREA}<label id="x">Agree <input type="checkbox"></label>`, false],
  ['a label of a button', `${AREA}<label id="x" for="b">Agree</label><button id="b">Go</button>`, true],
  ...['option', 'menuitemcheckbox', 'menuitemradio', 'checkbox', 'radio', 'switch', 'gridcell', 'treeitem', 'tab', 'combobox', 'listbox', 'textbox', 'searchbox', 'slider', 'spinbutton'].map(
    (role): [string, string, boolean] => [`the role ${role}`, `${AREA}<div id="x" role="${role}">Part</div>`, false],
  ),
  ['the role menuitem', `${AREA}<div id="x" role="menuitem">Part</div>`, true],
  ['the role button', `${AREA}<div id="x" role="button">Part</div>`, true],
  ['a role that is no control', `${AREA}<div id="x" role="region">Part</div>`, true],
  ['a button in an option', `${AREA}<div role="option"><button id="x">Part</button></div>`, true],
  ['a picture in a button', `${AREA}<button><span id="x" role="img">Part</span></button>`, true],
  ['a summary', `${AREA}<details><summary id="x">More</summary></details>`, false],
  ['a button in a toolbar before the field', `<div role="toolbar"><button id="x">Part</button></div>${AREA}`, false],
  ['a plain part of a toolbar before the field', `<div role="toolbar"><span id="x">Part</span></div>${AREA}`, false],
  ['a button in a menu bar before the field', `<div role="menubar"><button id="x">Part</button></div>${AREA}`, false],
  ['a button in a list of tabs before the field', `<div role="tablist"><button id="x">Part</button></div>${AREA}`, false],
  ['a button in a toolbar after the field', `${AREA}<div role="toolbar"><button id="x">Part</button></div>`, true],
  ['a button in a toolbar around the field', `<div role="toolbar"><button id="x">Part</button>${AREA}</div>`, true],
  ['a button in a toolbar between two fields', `${AREA}<div role="toolbar"><button id="x">Part</button></div><textarea>two</textarea>`, true],
  ['a toggle in a toolbar between two fields', `${AREA}<div role="toolbar"><button id="x" aria-pressed="false">Part</button></div><textarea>two</textarea>`, false],
  ['a button in a toolbar before two fields', `<div role="toolbar"><button id="x">Part</button></div>${AREA}<textarea>two</textarea>`, false],
  ['a toggle in a toolbar after the field', `${AREA}<div role="toolbar"><button id="x" aria-pressed="false">Part</button></div>`, false],
  ['a toggle in no toolbar', `${AREA}<button id="x" aria-pressed="false">Part</button>`, true],
  ['a control that opens something', `${AREA}<button id="x" aria-haspopup="menu">Part</button>`, false],
  ['a control that opens nothing', `${AREA}<button id="x" aria-haspopup="false">Part</button>`, true],
  ['a control that unfolds something', `${AREA}<button id="x" aria-expanded="false">Part</button>`, false],
  ['a button for a popover', `${AREA}<button id="x" popovertarget="p">Part</button><div id="p" popover>Pop</div>`, false],
  ['a link to another path', `${AREA}<a id="x" href="/threads">Part</a>`, false],
  ['a link to another query', `${AREA}<a id="x" href="?body=other">Part</a>`, false],
  ['a link to a place of the page', `${AREA}<a id="x" href="#place">Part</a>`, true],
  ['a link that is a script', `${AREA}<a id="x" href="javascript:void 0">Part</a>`, true],
  ['a link with the role of a button', `${AREA}<a id="x" role="button" href="/threads">Part</a>`, true],
  ['a button with the hand as cursor', `${AREA}<button id="x" style="cursor:pointer">Part</button>`, true],
  ['a button of a form that closes its dialog', `${AREA}<dialog open><form method="dialog"><button id="x">Close</button></form></dialog>`, true],
  ['a plain text', `${AREA}<p id="x">Part</p>`, true],
  ['a toolbar in a shadow root before a field in its slot', `<div id="host">${AREA}</div><script>document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<div role="toolbar"><span>Part</span></div><slot></slot>'</script><button id="x" hidden></button>`, false],
  ['a button beside a text area in a shadow root', `<div id="host"></div><script>document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<textarea>a draft</textarea>'</script><button id="x">Part</button>`, true],
  // A part that is harmless by itself around a field and something that is no control.
  ...['treeitem', 'tab', 'option', 'gridcell'].flatMap((role): Array<[string, string, boolean]> => [
    [`a plain part of the role ${role} with a field in it`, `<div role="${role}">Comment ${AREA}<div id="x">Part</div></div>`, true],
    [`a plain part of the role ${role} beside a field`, `${AREA}<div role="${role}"><div id="x">Part</div></div>`, false],
  ]),
  ['a plain part of an entry that unfolds with a field in it', `<div role="treeitem" aria-expanded="true">Comment ${AREA}<div id="x">Part</div></div>`, true],
  ['a check box in a tree item with a field in it', `<div role="treeitem">Comment ${AREA}<div id="x" role="checkbox">Part</div></div>`, false],
  ['a plain part of a tree item with a field in a frame in it', `<div role="treeitem">Comment <iframe srcdoc="<body contenteditable>a draft</body>"></iframe><div id="x">Part</div></div>`, true],
  ['a plain part of the label of a text area', `<label>Comment ${AREA}<span id="x">Part</span></label>`, true],
  ['a label of a text input beside a field', `${AREA}<label id="x" for="t">Title</label><input id="t">`, true],
  ['a plain part of the label of a check box', `${AREA}<label><input type="checkbox"><span id="x">Part</span></label>`, false],
  ['a plain part of the label of a check box with a field in it', `<label><input type="checkbox">Other ${AREA}<span id="x">Part</span></label>`, true],
  // Fields that do not count.
  ['a button beside an empty text area', `<textarea> </textarea><button id="x">Part</button>`, false],
  ['a button beside a hidden text area', `<textarea style="display:none">a</textarea><button id="x">Part</button>`, false],
  ['a button beside an input that the engine did not fill', `<input value="a"><button id="x">Part</button>`, false],
  ['a button beside an empty editor', `<div contenteditable><p><br></p></div><button id="x">Part</button>`, false],
  ['a button beside an editor with a placeholder', `<div contenteditable><p><span contenteditable="false" style="user-select:none">Write</span></p></div><button id="x">Part</button>`, false],
  ['a button beside an editor with one picture', `<div contenteditable><img width="16" height="16" alt="smile"></div><button id="x">Part</button>`, true],
  ['a button beside an editor with a fixed part', `<div contenteditable><span contenteditable="false">Name</span></div><button id="x">Part</button>`, true],
  ['a button beside a text area of a search', `<form role="search"><textarea>a</textarea></form><button id="x">Part</button>`, false],
  ['a button in the same search', `<form role="search"><textarea>a</textarea><button id="x" type="button">Part</button></form>`, true],
]

test('every kind of control asks or does not ask as the rule says', async (t) => {
  const acting = await startActing(t)
  for (const [what, html, isAsked] of RULE) {
    await t.test(what, async () => {
      await acting.openNext(given(html))
      const isInShadow = html.includes('<slot>')
      const action = isInShadow ? { type: 'click', ref: await refOfText(acting, 'Part') } : click('#x')
      assert.equal(await asks(acting, action), isAsked)
    })
  }
})

async function refOfText(acting: Acting, text: string): Promise<string> {
  const { snapshot } = await acting.content()
  const ref = new RegExp(`\\[ref=(\\w+)\\][^\\n]*: ${text}`).exec(snapshot)?.[1]
  assert.ok(ref, snapshot)
  return ref
}

const KEYS: Array<[what: string, html: string, key: string, asks: boolean]> = [
  ['Enter on a button', `${AREA}<button id="x">Go</button>`, 'Enter', true],
  ['Space on a button', `${AREA}<button id="x">Go</button>`, 'Space', true],
  ['Enter on a button without a text on the page', `<button id="x">Go</button>`, 'Enter', false],
  ['Space in a text area', `${AREA}<textarea id="x"></textarea>`, 'Space', false],
  ['Space in an input', `${AREA}<input id="x">`, 'Space', false],
  ['Space on a check box', `${AREA}<input id="x" type="checkbox">`, 'Space', false],
  ['Enter on an option', `${AREA}<div id="x" role="option" tabindex="0">Go</div>`, 'Enter', false],
  ['Enter on a link to another page', `${AREA}<a id="x" href="/threads">Go</a>`, 'Enter', false],
  ['Enter with the focus on nothing', AREA, 'Enter', true],
  ['Enter in a field whose form closes a dialog', `${AREA}<dialog open><form method="dialog"><input id="x"></form></dialog>`, 'Enter', true],
  ['Tab on a button', `${AREA}<button id="x">Go</button>`, 'Tab', false],
]

test('Enter and Space ask by the same rule', async (t) => {
  const acting = await startActing(t)
  for (const [what, html, key, isAsked] of KEYS) {
    await t.test(what, async () => {
      const page = await acting.openNext(given(html))
      if (html.includes('id="x"')) await page.focus('#x')
      assert.equal(await asks(acting, { type: 'press', key }), isAsked)
    })
  }
})

test('a text that the engine did not type counts too', async (t) => {
  const acting = await startActing(t)
  const button = '<button id="x">Post</button>'
  const cases: Array<[string, () => Promise<Page>]> = [
    ['from the address', () => acting.open(`${given(`<textarea id="t"></textarea>${button}<script>document.getElementById('t').value = new URLSearchParams(location.search).get('draft')</script>`)}&draft=hello`)],
    [
      'from a saved draft',
      async () => {
        await (await acting.open('/')).evaluate(`localStorage.setItem('draft', 'hello')`)
        return acting.open(given(`<div id="t" contenteditable></div>${button}<script>document.getElementById('t').textContent = localStorage.getItem('draft')</script>`))
      },
    ],
    [
      'from the browser after the way back',
      async () => {
        // The browser does not keep a page whole on which it blocked a popup, so the way back loads it anew.
        const page = await acting.open(given(`<textarea id="t"></textarea>${button}<script>open('about:blank')</script>`))
        await page.fill('#t', 'hello')
        // Without this the field can come back empty when the page is left within a second of the text.
        await page.evaluate(`history.replaceState(null, '')`)
        await page.goto(`${acting.site.url}/`)
        await page.goBack()
        assert.equal(await page.evaluate(`performance.getEntriesByType('navigation')[0].type`), 'back_forward')
        await waitFor('the text', async () => (await page.inputValue('#t')) === 'hello')
        return page
      },
    ],
  ]
  for (const [what, open] of cases) {
    await t.test(what, async () => {
      await open()
      assert.equal(await asks(acting, click('#x')), true)
      const fields = acting.questions.at(-1)?.summary.fields as object[]
      assert.deepEqual(fields.map((field) => 'byAgent' in field), [false])
    })
  }
})

test('a text in a frame counts and a toolbar before the frame does not ask', async (t) => {
  const acting = await startActing(t)
  const frame = `<iframe srcdoc="<body contenteditable>a draft</body>"></iframe>`
  await acting.open(given(`<div role="toolbar"><button id="bold">Bold</button></div>${frame}<div role="toolbar"><button id="post">Post</button></div>`))
  assert.equal(await asks(acting, click('#bold')), false)
  assert.equal(await asks(acting, click('#post')), true)
  const [field] = acting.questions.at(-1)?.summary.fields as object[]
  assert.deepEqual(field, { name: '', label: '', type: 'editable', value: 'a draft', length: 7, masked: false, hidden: false, frame: 'about: (not a web address)' })
})

test('only a request to the site of the page ends the count of a field that is gone', async (t) => {
  const acting = await startActing(t)
  for (const [n, [what, button, isAsked]] of ([
    ['a request to its own host', '#own', false],
    ['a beacon to its own host', '#beacon', true],
    ['a request to another host', '#foreign', true],
  ] as const).entries()) {
    await t.test(what, async () => {
      const before = acting.questions.length
      await acting.openNext('/composers/leaving')
      const call = acting.act([{ type: 'type', selector: '#text', text: 'hello' }, click(button)])
      await acting.answer(await acting.question(before), true)
      await call
      await waitFor('the request', () => acting.site.posts.length === n + 1)
      assert.equal(acting.site.posts[n]?.body, 'hello')
      assert.equal(await asks(acting, click('#next')), isAsked)
      assert.equal(acting.questions.length, before + (isAsked ? 2 : 1))
      if (!isAsked) return
      const fields = acting.questions.at(-1)?.summary.fields as Array<{ value: string; gone?: true }>
      assert.deepEqual(fields.map(({ value, gone }) => [value, gone]), [['hello', true]])
    })
  }
})

test('a plain part of a tree item asks when a text that is gone may have been in it', async (t) => {
  const acting = await startActing(t)
  const item = (field: string, kept: string): string =>
    given(`<div role="treeitem">Comment <div id="box">${field}</div><button id="show" aria-expanded="false">Preview</button><div id="x">Post</div></div>
      <script>document.getElementById('show').onclick = () => { const kept = ${kept}; document.getElementById('box').textContent = kept }</script>`)
  for (const [what, html, value] of [
    ['a text area', item('<textarea></textarea>', `document.querySelector('textarea').value`), 'hello'],
    ['a frame', item('<iframe srcdoc="<body contenteditable></body>"></iframe>', `document.querySelector('iframe').contentDocument.body.innerText`), undefined],
  ] as const) {
    await t.test(what, async () => {
      await acting.openNext(html)
      const ref = await waitFor('the text box', async () => (await acting.content()).elements.find(({ role }) => role === 'textbox')?.ref)
      await acting.act([{ type: 'type', ref, text: 'hello' }, click('#show')])
      assert.equal(await asks(acting, click('#x')), true)
      const fields = acting.questions.at(-1)?.summary.fields as Array<{ value?: string; gone?: true }>
      assert.deepEqual(fields.map(({ value, gone }) => [value, gone]), [[value, true]])
    })
  }
})
