import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Acting } from '../helpers/acting.ts'
import { startActing } from '../helpers/acting.ts'
import { busyPage, endCallAtRestore, watchJobs } from '../helpers/out-of-time.ts'
import type { Page } from '../helpers/user.ts'
import { waitFor } from '../helpers/wait.ts'
import { given } from '../site/server.ts'

const SHORT = { timeoutMs: 1_200 }
const SHADOW = (html: string): string => `<div id="host"></div><script>document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = ${JSON.stringify(html)}</script>`
const framed = (html: string): string => `<iframe srcdoc="${html.replaceAll('&', '&amp;').replaceAll('"', '&quot;')}"></iframe>`

const shows = async (acting: Acting, text: string): Promise<void> => {
  const { results } = await acting.act([{ type: 'wait', text }], { timeoutMs: 10_000 })
  assert.deepEqual(results, [{ type: 'wait' }])
}
/** Returns how long the call took. */
const isInVain = async (acting: Acting, text: string, fields: object = SHORT): Promise<number> => {
  const begin = performance.now()
  const { message, tabId } = await acting.fails(504, 'timeout', [{ type: 'wait', text }], fields)
  assert.deepEqual([message, tabId], ['The page did not get into this state. Read the content to see how it is now, or wait again.', acting.tabId], text)
  return performance.now() - begin
}

test('a wait for a text ends when the page shows it', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open(given('<p>Here</p>'))
  await page.evaluate(`setTimeout(() => document.body.insertAdjacentHTML('beforeend', '<p>Posted</p>'), 1000)`)
  const begin = performance.now()
  await shows(acting, 'Posted')
  const took = performance.now() - begin
  assert.ok(took > 600 && took < 4_000, `${took} ms`)
  // It is there already.
  await shows(acting, 'Here')
  assert.ok((await isInVain(acting, 'Never')) > 800)
})

test('spaces, line breaks and case do not matter in a wait for a text', async (t) => {
  const acting = await startActing(t)
  await acting.open(given('<p>Your   reply\n <b>was</b> SENT</p><p>to the&nbsp;list</p><p style="text-transform:uppercase">loud</p><p>a.c [x]</p>'))
  for (const text of ['your reply was sent', ' Your\nreply  WAS sent\t to ', 'sent to the list', 'Loud', 'A.C [X]']) await shows(acting, text)
  // It is no pattern.
  await isInVain(acting, 'a.*x')
})

test('a wait for a text does not find what is only in a field or an editor', async (t) => {
  const acting = await startActing(t)
  const only: Array<[string, string]> = [
    ['textarea', '<textarea>typed words</textarea>'],
    ['input', '<input value="typed words">'],
    ['list', '<select><option>typed words</option></select>'],
    ['editor', '<div contenteditable><p>typed</p><p>words</p></div>'],
    ['two editors', '<div contenteditable>typed words</div><p>Between</p><div contenteditable>typed words</div>'],
    ['editor in a line', '<p>One <span contenteditable>typed words</span> two</p>'],
    ['editor in a shadow root', SHADOW('<div contenteditable>typed words</div>')],
    ['editable page', '<p>typed words</p><script>document.designMode = "on"</script>'],
    ['text around an editor', '<p>type<span contenteditable>x</span>d words</p>'],
  ]
  for (const [what, html] of only) {
    await t.test(what, async () => {
      await acting.open(given(`<p>Around</p>${html}`))
      await isInVain(acting, 'typed words')
      if (what !== 'editable page') await shows(acting, 'around')
    })
  }
  for (const html of [
    '<div contenteditable>typed words</div><p>typed words</p>',
    // A part of the text of the page is in the editor too.
    '<p>typed words</p><div contenteditable>typed</div>',
    '<div>typed <b>words</b><span contenteditable>words</span></div>',
  ]) {
    await acting.open(given(html))
    await shows(acting, 'typed words')
  }
})

test('a wait for a text looks in open shadow roots and in frames', async (t) => {
  const acting = await startActing(t)
  await acting.open(given(SHADOW('<p>In the <b>shadow</b> <slot></slot></p>').replace('></div>', '><i>of a slot</i><u slot="none">nowhere</u></div>') + framed('<p>In the frame</p>')))
  await shows(acting, 'in the shadow of a slot')
  await shows(acting, 'in the frame')
  await isInVain(acting, 'nowhere')
})

test('a wait for a text finds only what is drawn', async (t) => {
  const acting = await startActing(t)
  await acting.open(
    given(`<p>Seen</p><p hidden>not drawn</p><p style="visibility:hidden">not drawn</p><details>not drawn<input><p>not drawn</p></details>
      <div style="display:none">not drawn<input></div><div style="visibility:hidden">not drawn<input></div><iframe style="display:none" srcdoc="not drawn"></iframe>`),
  )
  await shows(acting, 'seen')
  await isInVain(acting, 'not drawn')
})

test('the body of a frame that the user edits is an editor for a wait for a text', async (t) => {
  const acting = await startActing(t)
  const editor = framed('<body contenteditable><p>typed words</p></body>')
  for (const html of [editor, framed('<p>typed words</p><script>document.designMode = "on"</script>')]) {
    const page = await acting.open(given(`<p>Around</p>${html}`))
    await waitFor('the editor', async () => (await acting.content()).elements.some(({ editable, value }) => editable && value === 'typed words'))
    await isInVain(acting, 'typed words')
    await page.evaluate(`document.body.insertAdjacentHTML('beforeend', '<p>typed words</p>')`)
    await shows(acting, 'typed words')
  }
})

const SECRET = 'Hunter2xyz'
const LOGIN = `<input id="pw" type="password" value="${SECRET}">`

test('a wait for a text does not tell what a secret field holds', async (t) => {
  // The waits end by this limit and long before their calls, also on a slow computer.
  const acting = await startActing(t, { waitMs: 1_000 })
  const fields = { timeoutMs: 30_000 }
  const page = await acting.open(
    given(`${LOGIN}<p>before ${SECRET} after</p><p style="text-transform:uppercase">loud ${SECRET} end</p>${framed(`<p>framed ${SECRET} text</p>`)}${SHADOW(`<p>shadow ${SECRET} text</p>`)}`),
  )
  await waitFor('the frame', () => page.frames()[1]?.evaluate<boolean>(`document.body?.innerText.includes('framed')`))
  // The rest of these lines is found.
  for (const text of ['before after', 'loud end', 'framed text', 'shadow text']) await shows(acting, text)
  const times: number[] = []
  for (const text of [SECRET, 'hunter2XYZ', 'Hunter', '2xyz', `before ${SECRET} after`, `loud ${SECRET}`, 'framed h', 'shadow h']) times.push(await isInVain(acting, text, fields))
  const others = [await isInVain(acting, 'Another2abc', fields), await isInVain(acting, 'before Another2abc', fields)]
  const all = [...times, ...others]
  t.diagnostic(`secrets ${times.map(Math.round).join()} ms, others ${others.map(Math.round).join()} ms`)
  // Two looks with their pauses.
  assert.ok(Math.max(...all) - Math.min(...all) < 700, all.map(Math.round).join())
})

test('a wait for a text does not find a secret that the page draws in two lines', async (t) => {
  const acting = await startActing(t)
  await acting.open(given('<input type="password" value="two words9"><p>see two<br>words9 end</p>'))
  await isInVain(acting, 'two words9')
  await shows(acting, 'see end')
})

/** Runs the work around each question of this name to the main frame, or around each look for this selector in it. */
function around(page: Page, asked: string, work: (ask: () => Promise<unknown>) => Promise<unknown>): void {
  const frame = page.mainFrame()
  const evaluate = frame.evaluate.bind(frame) as (...args: unknown[]) => Promise<unknown>
  frame.evaluate = ((...args: unknown[]) => {
    const isIt = Array.isArray(args[1]) ? args[1][1] === asked : String(args[0]).includes(`querySelectorAll.call(document, ${JSON.stringify(asked)})`)
    return isIt ? work(() => evaluate(...args)) : evaluate(...args)
  }) as typeof frame.evaluate
}

test('a wait for a text takes out the secrets from before and after it reads the text', async (t) => {
  const acting = await startActing(t)
  for (const [when, html, change] of [
    ['before', LOGIN, `document.getElementById('pw')?.remove()`],
    ['after', '', `document.getElementById('pw') ?? document.body.insertAdjacentHTML('beforeend', '${LOGIN}')`],
  ] as const) {
    const page = await acting.open(given(`${html}<p id="shown">see ${SECRET}</p>`))
    let looks = 0
    around(page, 'drawn', async (ask) => {
      looks++
      if (when === 'before') await page.evaluate(change)
      const text = await ask()
      if (when === 'after') await page.evaluate(change)
      // No later look has this text without its field.
      else await page.evaluate(`document.getElementById('shown').textContent = ''`)
      return text
    })
    await isInVain(acting, SECRET)
    assert.ok(looks > 0, when)
  }
})

test('a wait for a text finds nothing while the page does not say which fields it has', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open(given(`<p>Shown</p>${framed('<p>In the frame</p>')}`))
  await shows(acting, 'In the frame')
  let isSilent = true
  around(page, 'fields', (ask) => (isSilent ? Promise.reject(new Error('silent')) : ask()))
  await isInVain(acting, 'Shown')
  await isInVain(acting, 'In the frame')
  isSilent = false
  await shows(acting, 'Shown')
})

test('one look for a text on a page with 10,000 elements is cheap', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open(given('<div id="list"></div><div contenteditable>typed words</div>'))
  await page.evaluate(`document.getElementById('list').innerHTML = Array.from({ length: 2500 }, (_, n) => '<div class="row"><a href="/' + n + '">Row ' + n + '</a> <span>by <b>somebody</b></span></div>').join('')`)
  const times: number[] = []
  around(page, 'drawn', async (ask) => {
    const begin = performance.now()
    const text = await ask()
    times.push(performance.now() - begin)
    return text
  })
  await shows(acting, 'row 2499 by somebody')
  const looks: number[] = []
  for (let n = 0; n < 5; n++) {
    const [begin, before] = [performance.now(), times.length]
    await shows(acting, 'row 2499 by somebody')
    assert.equal(times.length, before + 1, 'one read of the text for each look')
    looks.push(performance.now() - begin)
  }
  t.diagnostic(`read of the text ${times.map(Math.round).join()} ms, whole calls ${looks.map(Math.round).join()} ms`)
  assert.ok(Math.min(...times) < 500, times.join())
})

const LINK = '<a id="gone" href="#x">Sending</a>'
const isOver = async (acting: Acting, ref: string, state: string): Promise<number> => {
  const begin = performance.now()
  assert.deepEqual((await acting.act([{ type: 'wait', ref, state }])).results, [{ type: 'wait' }])
  return performance.now() - begin
}

test('a wait with a ref ends when its element is gone or can not be seen', async (t) => {
  // A wait in vain ends by this limit and long before its call, also on a slow computer.
  const acting = await startActing(t, { waitMs: 5_000 })
  for (const [place, state, change] of [
    ['page', 'detached', 'remove()'],
    ['page', 'hidden', 'remove()'],
    ['page', 'hidden', `style.display = 'none'`],
    ['page', 'hidden', `style.visibility = 'hidden'`],
    ['shadow', 'hidden', 'remove()'],
    ['frame', 'detached', 'remove()'],
  ] as const) {
    await t.test(`${place}, ${state}, ${change}`, async () => {
      const page = await acting.open(given({ page: LINK, shadow: SHADOW(LINK), frame: framed(LINK) }[place]))
      const ref = await waitFor('the link', async () => (await acting.content()).elements.find(({ name }) => name === 'Sending')?.ref)
      await acting.fails(504, 'timeout', [{ type: 'wait', ref, state }], { timeoutMs: 30_000 })
      const root = { page: 'document', shadow: `document.getElementById('host').shadowRoot`, frame: `document.querySelector('iframe').contentDocument` }[place]
      await page.evaluate(`setTimeout(() => { ${root}.getElementById('gone').${change} }, 1000)`)
      const took = await isOver(acting, ref, state)
      assert.ok(took > 600 && took < 4_000, `${took} ms`)
      // It is in the set and gone already.
      assert.ok((await isOver(acting, ref, state)) < 3_000)
    })
  }
})

test('a wait for the end of an element goes on while it is only hidden', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open(given(LINK))
  const ref = await acting.ref('link', 'Sending')
  await page.evaluate(`document.getElementById('gone').style.display = 'none'`)
  await acting.fails(504, 'timeout', [{ type: 'wait', ref, state: 'detached' }], SHORT)
})

test('a wait takes only refs that the last content of this page gave out', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open(given(LINK))
  const refused = async (ref: string): Promise<void> => {
    const { message, tabId } = await acting.fails(404, 'element_not_found', [{ type: 'wait', ref, state: 'hidden' }])
    assert.match(message, /Read the content first/)
    assert.equal(tabId, acting.tabId)
  }
  // The page has this ref, but no content has given it out.
  const [, unread = ''] = /link "Sending" \[ref=(e\d+)\]/.exec(await page.ariaSnapshot({ mode: 'ai' })) ?? []
  assert.notEqual(unread, '')
  await refused(unread)

  const ref = await acting.ref('link', 'Sending')
  for (const other of ['e99999', 'f7e1', `${ref} >> a`, '']) await refused(other)
  // Another address of the same page changes nothing.
  await page.evaluate(`history.pushState(null, '', '/elsewhere')`)
  await acting.fails(504, 'timeout', [{ type: 'wait', ref, state: 'hidden' }], SHORT)

  await acting.agent.navigate(acting.tabId, `${acting.site.url}/form`)
  await refused(ref)
  // Not every ref is refused after that.
  const link = await acting.ref('link', 'A link')
  await page.evaluate(`setTimeout(() => { location.href = '/' }, 800)`)
  assert.ok((await isOver(acting, link, 'detached')) > 400, 'a new page ends the wait')
})

const isOpen = async (acting: Acting): Promise<boolean> => (await acting.agent.tabs(acting.profileId)).some(({ id }) => id === acting.tabId)
const HOW_NOW = 'Read the content to see how it is now, or wait again.'

for (const [what, wait, timeoutMs, expected] of [
  ['a wait in vain', { selector: '#nothing' }, 3_000, `The page did not get into this state. ${HOW_NOW}`],
  ['a wait that is longer than the call', { ms: 20_000 }, 3_000, 'The wait is longer than the time that is left. Send a larger timeoutMs or a shorter wait.'],
] as const) {
  test(`${what} keeps the tab when the call runs out of time before its answer`, async (t) => {
    const acting = await startActing(t)
    const page = await acting.open(given('<p>Here</p>'))
    const job = watchJobs(t)
    let hasEnded = false
    endCallAtRestore(t, page, job, () => (hasEnded = true))
    const { message, tabId } = await acting.fails(504, 'timeout', [{ type: 'wait', ...wait }], { timeoutMs })
    assert.deepEqual([message, tabId, hasEnded], [expected, acting.tabId, true])
    assert.ok(await isOpen(acting), 'the tab is open')
  })
}

for (const [what, wait, asked] of [
  ['an element', { selector: '#nothing' }, '#nothing'],
  ['a text', { text: 'Never' }, 'drawn'],
] as const) {
  for (const isFreed of [true, false]) {
    test(`a wait for ${what} whose last look ${isFreed ? 'ends soon after the call keeps the tab' : 'does not end says that the tab was closed'}`, async (t) => {
      const acting = await startActing(t, { readyMs: 1_000 })
      const page = await acting.open(given('<p>Here</p>'))
      const busy = await busyPage(t, page)
      const job = watchJobs(t)
      let endedAt = 0
      let looks = 0
      around(page, asked, (ask) => {
        if (looks++ > 0) return ask()
        busy.begin()
        job().signal.addEventListener('abort', () => {
          endedAt = performance.now()
          // The engine waits for the look for 2 s here.
          if (isFreed) setTimeout(() => void busy.end(), 300)
        })
        return ask()
      })
      const { message, tabId } = await acting.fails(504, 'timeout', [{ type: 'wait', ...wait }], { timeoutMs: 3_000 })
      t.diagnostic(`answered ${Math.round(performance.now() - endedAt)} ms after the end of the call`)
      const rest = isFreed ? '' : ' The page did not answer after that and the tab was closed. Open the page again first.'
      assert.deepEqual([message, tabId], [`The page did not get into this state. ${HOW_NOW}${rest}`, isFreed ? acting.tabId : undefined])
      assert.equal(await isOpen(acting), isFreed, 'whether the tab is open')
      if (isFreed) await shows(acting, 'Here')
    })
  }
}

test('a wait for a page to load whose last look ends soon after the call keeps the tab', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open(given('<p>Here</p>'))
  const job = watchJobs(t)
  t.mock.method(page, 'waitForLoadState', async () => {
    const { signal } = job()
    await new Promise((resolve) => signal.addEventListener('abort', resolve))
    await sleep(300)
  })
  const { message, tabId } = await acting.fails(504, 'timeout', [{ type: 'wait', for: 'load' }], { timeoutMs: 3_000 })
  assert.deepEqual([message, tabId], [`The page is still loading. ${HOW_NOW}`, acting.tabId])
  assert.ok(await isOpen(acting), 'the tab is open')
})
