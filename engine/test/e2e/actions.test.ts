import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { MAX_MOUSE_STEP } from '../../src/human.ts'
import { eventsOf, opensAtKey, startActing } from '../helpers/acting.ts'
import { captureLog } from '../helpers/log.ts'
import { waitFor } from '../helpers/wait.ts'
import { given } from '../site/server.ts'

const value = (id: string): string => `document.getElementById('${id}').value`

test('every type of action does its work', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open('/form')
  const [name, agree] = [await acting.ref('textbox', 'Name'), await acting.ref('checkbox', 'Agree')]
  const call = acting.act([
    { type: 'type', ref: name, text: 'Ada Lövelace \u{1f600}' },
    { type: 'click', ref: agree },
    { type: 'click', selector: '#blue' },
    { type: 'select', selector: '#size', value: 'm' },
    { type: 'click', selector: '#volume' },
    { type: 'press', key: 'end' },
    { type: 'wait', ms: 10 },
    { type: 'wait', for: 'load' },
    { type: 'wait', selector: '#form' },
    { type: 'wait', selector: '#soon', state: 'hidden' },
    { type: 'click', selector: '#wrapped' },
  ])
  // Only about the link to a place of the page, because the name is there by then.
  await acting.answer(await acting.question(), true)
  const { results, url, title } = await call
  assert.equal(acting.questions.length, 1)
  assert.deepEqual(results.map((result) => Object.keys(result)), results.map(() => ['type']))
  assert.equal(results.map(({ type }) => type).join(), 'type,click,click,select,click,press,wait,wait,wait,wait,click')
  assert.deepEqual([url, title], [`${acting.site.url}/form#wrapped-link`, 'Form'])
  assert.equal(await page.evaluate(value('name')), 'Ada Lövelace \u{1f600}')
  assert.equal(await page.isChecked('#agree'), true)
  assert.equal(await page.isChecked('#blue'), true)
  assert.equal(await page.evaluate(value('size')), 'm')
  assert.equal(await page.evaluate(value('volume')), '10')
  await acting.act([{ type: 'select', selector: '#size', label: 'Small' }])
  assert.equal(await page.evaluate(value('size')), 's')
  assert.deepEqual(acting.site.posts, [])
})

test('typing replaces what a field has or adds to its end', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open('/form')
  for (const id of ['name', 'notes']) {
    await page.fill(`#${id}`, 'one two')
    await acting.act([{ type: 'type', selector: `#${id}`, text: ' three', clear: false }])
    assert.equal(await page.evaluate(value(id)), 'one two three')
    await acting.act([{ type: 'type', selector: `#${id}`, text: 'four' }])
    assert.equal(await page.evaluate(value(id)), 'four')
    await acting.act([{ type: 'type', selector: `#${id}`, text: '' }])
    assert.equal(await page.evaluate(value(id)), '')
  }
})

test('typing is refused for an element that takes no text', async (t) => {
  // A field that is read only is waited for until this time is up.
  const acting = await startActing(t, { readyMs: 500 })
  await acting.open('/form')
  for (const id of ['fixed', 'agree', 'day', 'size', 'start', 'link']) {
    const { message } = await acting.fails(400, 'bad_request', [{ type: 'type', selector: `#${id}`, text: '1' }])
    assert.match(message, id === 'fixed' ? /read only/ : /does not take text/, id)
  }
})

test('a text is added at the end of a field with one line whose text runs from right to left', async (t) => {
  const acting = await startActing(t)
  const word = '\u05e9\u05dc\u05d5\u05dd'
  const page = await acting.open(given(`<input id="field" dir="rtl" value="${word}">`))
  await acting.act([{ type: 'type', selector: '#field', text: ' \u05d0\u05d1', clear: false }])
  assert.equal(await page.evaluate(value('field')), `${word} \u05d0\u05d1`)
})

test('elements in a frame and in a shadow root are reached by their refs', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open('/secrets')
  const boxes = (await acting.content()).elements.filter(({ role, name }) => role === 'textbox' && name === 'Plain')
  await acting.act(boxes.map(({ ref }, n) => ({ type: 'type', ref, text: `text ${n}` })))
  const values = (await acting.content()).elements.filter(({ name }) => name === 'Plain').map(({ value }) => value)
  assert.deepEqual(values, ['text 0', 'text 1', 'text 2'])
  assert.equal(await page.frameLocator('iframe').locator('#plain').inputValue(), 'text 1')
})

test('a line break is refused in a field with one line and typed as a new line elsewhere', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open('/form')
  for (const text of ['hi\n', 'a\r\nb', '\r']) {
    const { message, index } = await acting.fails(400, 'bad_request', [{ type: 'type', selector: '#name', text }])
    assert.match(message, /"press" with the key Enter/)
    assert.equal(index, 0)
  }
  assert.equal(await page.evaluate(value('name')), '')
  await acting.act([
    { type: 'type', selector: '#notes', text: 'one\ntwo\r\nthree\rfour' },
    { type: 'type', selector: '#editable', text: 'one\ntwo' },
  ])
  assert.equal(await page.evaluate(value('notes')), 'one\ntwo\nthree\nfour')
  assert.equal(await page.innerText('#editable'), 'one\ntwo')
  // Many editors send on Enter alone. A text area gets no key at all.
  const breaks = (await eventsOf(page, 'keydown')).filter(({ key }) => key === 'Enter')
  assert.deepEqual(breaks.map(({ shiftKey, target }) => [shiftKey, target]), [[true, 'editable']])
  assert.deepEqual(acting.site.posts, [])
})

test('a target that is gone fails at once and one that is not clear is refused', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open('/form')
  const ref = await acting.ref('link', 'A link')
  await page.evaluate(`document.getElementById('link').remove()`)
  for (const target of [{ ref }, { ref: 'e99999' }, { ref: 'f7e1' }, { ref: 'e1 >> a' }, { selector: '#nothing' }]) {
    const started = Date.now()
    const { message, index, tabId } = await acting.fails(404, 'element_not_found', [{ type: 'click', ...target }])
    assert.ok(Date.now() - started < 1_000, JSON.stringify(target))
    assert.match(message, /Read the content again/)
    assert.deepEqual([index, tabId], [0, acting.tabId])
  }
  // Another page has none of the refs of the one before.
  const name = await acting.ref('textbox', 'Name')
  await acting.agent.navigate(acting.tabId, `${acting.site.url}/form?again`)
  await acting.fails(404, 'element_not_found', [{ type: 'click', ref: name }])

  assert.match((await acting.fails(400, 'bad_request', [{ type: 'click', selector: '#red, #blue' }])).message, /matches 2 elements/)
  // Only CSS, and nothing else that the browser library knows.
  for (const selector of ['', 'a[', 'text=Start', '#form >> button', 'xpath=//a']) {
    assert.match((await acting.fails(400, 'bad_request', [{ type: 'click', selector }])).message, /not valid CSS/, selector)
  }
  assert.deepEqual(await eventsOf(page, 'mousedown'), [])
})

test('a failure in the middle stops the list and has the results so far', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open('/form')
  const { index, results, tabId } = await acting.fails(404, 'element_not_found', [
    { type: 'click', selector: '#ask' },
    { type: 'click', selector: '#agree' },
    { type: 'click', selector: '#nothing' },
    { type: 'click', selector: '#blue' },
  ])
  assert.deepEqual([index, tabId], [2, acting.tabId])
  assert.deepEqual(results?.map(({ type, dialogs }) => [type, dialogs?.length]), [['click', 1], ['click', undefined]])
  assert.equal(await page.isChecked('#agree'), true)
  assert.equal(await page.isChecked('#blue'), false)
  // A list with a mistake in it does not start.
  const wrong = await acting.fails(400, 'bad_request', [{ type: 'click', selector: '#blue' }, { type: 'press', key: 'F5' }])
  assert.deepEqual([wrong.index, wrong.results], [1, undefined])
  assert.equal(await page.isChecked('#blue'), false)
})

test('an element that is covered, disabled or hidden is not clicked', async (t) => {
  const acting = await startActing(t, { readyMs: 600 })
  const page = await acting.open('/form')
  for (const [id, reason] of [['covered', /covers the element/], ['disabled', /is disabled/], ['soon', /not visible/]] as const) {
    const { message, tabId } = await acting.fails(400, 'bad_request', [{ type: 'click', selector: `#${id}` }])
    assert.match(message, reason)
    assert.equal(tabId, acting.tabId)
  }
  for (const type of ['mousedown', 'mouseup', 'click']) assert.deepEqual(await eventsOf(page, type), [], type)
  const { message } = await acting.fails(400, 'bad_request', [{ type: 'select', selector: '#size', value: 'l' }])
  assert.match(message, /option is disabled/)
  assert.match((await acting.fails(400, 'bad_request', [{ type: 'select', selector: '#size', value: 'xl' }])).message, /no such option/)
  assert.match((await acting.fails(400, 'bad_request', [{ type: 'select', selector: '#name', value: 'l' }])).message, /not a select/)
})

test('an element that comes late is waited for', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open('/form')
  await acting.act([
    { type: 'click', selector: '#start' },
    { type: 'click', selector: '#soon' },
    { type: 'click', selector: '#late' },
  ])
  await page.reload()
  await acting.act([{ type: 'click', selector: '#start' }, { type: 'wait', selector: '#late' }, { type: 'click', selector: '#late' }])
  assert.deepEqual((await eventsOf(page, 'click')).map(({ target }) => target), ['start', 'late'])
})

test('a wait that is in vain ends before the call and keeps the tab', async (t) => {
  const acting = await startActing(t)
  await acting.open('/form')
  for (const wait of [{ selector: '#nothing' }, { selector: '#form', state: 'detached' }, { selector: '#form', state: 'hidden' }]) {
    const { tabId, index } = await acting.fails(504, 'timeout', [{ type: 'wait', ...wait }], { timeoutMs: 800 })
    assert.deepEqual([tabId, index], [acting.tabId, 0])
  }
  await acting.fails(504, 'timeout', [{ type: 'wait', ms: 5_000 }], { timeoutMs: 800 })
  assert.equal((await acting.content()).title, 'Form')
})

test('dialogs, downloads and new tabs are in the result of the action that caused them', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open('/form')
  const { results } = await acting.act([
    { type: 'click', selector: '#agree' },
    { type: 'click', selector: '#ask' },
    { type: 'click', selector: '#open' },
    { type: 'click', selector: '#report' },
    { type: 'click', selector: '#agree' },
  ])
  assert.deepEqual(results.map((result) => Object.keys(result).slice(1).join()), ['', 'dialogs', 'openedTabs', 'downloads', ''])
  assert.deepEqual(results[1]?.dialogs, [{ type: 'confirm', message: `Sure? ${'x'.repeat(494)}` }])
  assert.equal(await page.getAttribute('#ask', 'title'), 'false')
  assert.deepEqual(results[3]?.downloads, ['report.txt'])
  const [opened] = results[2]?.openedTabs ?? []
  assert.deepEqual(opened, {
    id: opened?.id,
    profileId: acting.profileId,
    url: `${acting.site.url}/slow?ms=300`,
    title: 'Slow',
    status: 200,
  })
  assert.deepEqual((await acting.agent.tabs('work')).map(({ id }) => id), [acting.tabId, opened?.id])
})

const LONG = { type: 'type', selector: '#name', text: 'x'.repeat(300) }
const CAREFUL = [{ type: 'alert', message: 'Careful' }]
/** Ends the typing with an error of the action itself. */
const LEAVE = `location.href = '/'`
/** Keeps the page from ever ending the action that is under way. */
const HANG = 'void setTimeout(() => { for (;;); }, 0)'

test('an error names the tab and the dialog of the action that failed', async (t) => {
  const acting = await startActing(t, { pace: 1 })
  const page = await acting.open('/form')
  await opensAtKey(page, 'name')
  const failure = acting.fails(409, 'page_changed', [LONG], { timeoutMs: 60_000 })
  const openedTabs = await acting.otherTabs(1)
  await page.evaluate(LEAVE)
  const { tabId, index, results, happened } = await failure
  assert.deepEqual([tabId, index, results], [acting.tabId, 0, []])
  assert.deepEqual(happened, { dialogs: CAREFUL, openedTabs })
})

test('what an action did before the one that failed is only in its result', async (t) => {
  const acting = await startActing(t, { pace: 1 })
  const page = await acting.open('/form')
  await opensAtKey(page, 'name')
  const failure = acting.fails(409, 'page_changed', [{ type: 'click', selector: '#open' }, LONG], { timeoutMs: 60_000 })
  const [first, second] = await acting.otherTabs(2)
  await page.evaluate(LEAVE)
  const { index, results, happened } = await failure
  assert.equal(index, 1)
  assert.deepEqual(results, [{ type: 'click', openedTabs: [first] }])
  assert.deepEqual(happened, { dialogs: CAREFUL, openedTabs: [second] })
})

test('a tab that the page has closed again is not in the error', async (t) => {
  const acting = await startActing(t, { pace: 1 })
  const page = await acting.open('/form')
  await opensAtKey(page, 'name')
  const failure = acting.fails(409, 'page_changed', [LONG], { timeoutMs: 60_000 })
  await acting.otherTabs(1)
  await page.evaluate('opened.close()')
  await acting.otherTabs(0)
  await page.evaluate(LEAVE)
  assert.deepEqual((await failure).happened, { dialogs: CAREFUL })
})

test('a call that ran out of time names the tab that the page opened, also when its own is closed', async (t) => {
  const acting = await startActing(t, { pace: 1 })
  const page = await acting.open('/form')
  await opensAtKey(page, 'name')
  // The longer text would be refused, because it does not fit into the time.
  const failure = acting.fails(504, 'timeout', [{ ...LONG, text: 'x'.repeat(100) }], { timeoutMs: 15_000 })
  const openedTabs = await acting.otherTabs(1)
  await page.evaluate(HANG)
  const { tabId, happened } = await failure
  assert.equal(tabId, undefined)
  assert.deepEqual(happened, { dialogs: CAREFUL, openedTabs })
  assert.deepEqual(await acting.agent.tabs('work'), openedTabs)
})

test('a changed token ends a call on a page that hangs and the answer names the tab that the page opened', async (t) => {
  const acting = await startActing(t, { pace: 1 })
  const page = await acting.open('/form')
  await opensAtKey(page, 'name')
  const failure = acting.fails(401, 'unauthorized', [LONG], { timeoutMs: 60_000 })
  const openedTabs = await acting.otherTabs(1)
  // The call can't end in the moment that its own error has.
  await page.evaluate(HANG)
  await acting.engine.ok({ type: 'settings.update', token: 'new-token-9876543210-9876543210-9876543210' })
  assert.deepEqual((await failure).happened, { dialogs: CAREFUL, openedTabs })
})

test('a click that leads to another page waits for it', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open('/form')
  await page.evaluate(`document.getElementById('link').href = '/slow?ms=400'`)
  const { url, title } = await acting.act([{ type: 'click', selector: '#link' }, { type: 'wait', selector: 'p' }])
  assert.deepEqual([url, title], [`${acting.site.url}/slow?ms=400`, 'Slow'])
})

test('a click on a link whose server does not answer is done after a short wait', async (t) => {
  const acting = await startActing(t, { readyMs: 500, arriveMs: 300 })
  const page = await acting.open('/form')
  await page.evaluate(`document.getElementById('link').href = '/silent'`)
  const started = Date.now()
  const { results, url } = await acting.act([{ type: 'click', selector: '#link' }])
  assert.ok(Date.now() - started < 5_000, `${Date.now() - started} ms`)
  assert.deepEqual([results, url], [[{ type: 'click' }], `${acting.site.url}/form`])
})

test('the mouse goes a way to its target and its events are real', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open('/form')
  type Point = { x: number; y: number }
  const check = async (id: string): Promise<{ first: Point; last: Point; moves: Point[] }> => {
    const before = (await eventsOf(page, 'mousemove')).length
    await acting.act([{ type: 'click', selector: `#${id}` }])
    const moves = (await eventsOf(page, 'mousemove')).slice(before)
    assert.ok(moves.length >= 5, `${moves.length} moves`)
    const down = (await eventsOf(page, 'mousedown')).at(-1)
    const box = await page.locator(`#${id}`).boundingBox()
    assert.ok(down && box)
    // Not always the last one: the pointer of the display itself sends one when a window opens.
    const end = moves.findLastIndex(({ x, y }) => Math.hypot(down.x - x, down.y - y) < 2)
    const last = moves[end]
    assert.ok(last, 'no move to the point of the click')
    // The same at the start and on the way: such a move is further away from the next one than any step of the
    // way, so it is left out. A way that began somewhere else still shows, because its own steps are close.
    let first = last
    for (const move of moves.slice(0, end).reverse()) {
      if (Math.hypot(first.x - move.x, first.y - move.y) <= MAX_MOUSE_STEP + 1) first = move
    }
    const [across, along] = [(down.x - box.x) / box.width, (down.y - box.y) / box.height]
    assert.ok(across > 0.2 && across < 0.8 && along > 0.1 && along < 0.9, `${across} ${along}`)
    return { first, last, moves }
  }
  const { last } = await check('start')
  const { first, moves } = await check('link')
  const way = moves.map(({ x, y }) => `${Math.round(x)},${Math.round(y)}`).join(' ')
  assert.ok(Math.hypot(first.x - last.x, first.y - last.y) <= MAX_MOUSE_STEP + 1, `the next way starts where the last one ended: ${JSON.stringify({ last, first })} ${way}`)

  // A capture takes the mouse out of the window, so the next way comes in over an edge.
  await acting.agent.capture(`/tabs/${acting.tabId}/capture`, { format: 'png' })
  await check('start')

  await acting.act([{ type: 'type', selector: '#name', text: 'a b' }])
  for (const type of ['mousemove', 'mousedown', 'mouseup', 'click', 'keydown', 'input']) {
    const events = await eventsOf(page, type)
    assert.ok(events.length > 0 && events.every(({ isTrusted }) => isTrusted), type)
  }
})

test('a text is typed key by key at the pace of a person', async (t) => {
  const acting = await startActing(t, { pace: 1 })
  const page = await acting.open('/form')
  const text = 'A person types this.'
  await acting.act([{ type: 'type', selector: '#name', text }])
  // The Shift of a capital letter goes down together with the letter.
  const keys = (await eventsOf(page, 'keydown')).filter(({ key }) => key !== 'Shift')
  assert.equal(keys.map(({ key }) => key).join(''), text)
  const gaps = keys.slice(1).map(({ timeStamp }, n) => timeStamp - (keys[n]?.timeStamp ?? 0))
  const shown = gaps.map(Math.round).join()
  const sorted = [...gaps].sort((a, b) => a - b)
  const middle = sorted[Math.floor(sorted.length / 2)] ?? 0
  const whole = (keys.at(-1)?.timeStamp ?? 0) - (keys[0]?.timeStamp ?? 0)
  // A pause is 40 to 120 ms. On a busy computer one key can come late, which makes the gap before it
  // longer and the one after it shorter. So single gaps get more room than the middle one and the sum.
  assert.ok(Math.min(...gaps) > 15, shown)
  assert.ok(middle > 40 && middle < 130, shown)
  assert.ok(whole > gaps.length * 40 && whole < gaps.length * 150, shown)
  assert.ok(new Set(gaps.map(Math.round)).size > 5)
})

test('a text that can not be typed in time is refused before the first key', async (t) => {
  const acting = await startActing(t, { pace: 1 })
  const page = await acting.open('/form')
  const { message, tabId } = await acting.fails(
    504,
    'timeout',
    [{ type: 'type', selector: '#name', text: 'x'.repeat(100) }],
    { timeoutMs: 3_000 },
  )
  assert.match(message, /too long for the time/)
  assert.equal(tabId, acting.tabId)
  assert.deepEqual([await eventsOf(page, 'keydown'), await page.evaluate(value('name'))], [[], ''])
})

test('a page is scrolled in uneven steps by a distance and to an element', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open('/form')
  await page.evaluate(`document.body.insertAdjacentHTML('beforeend', '<div style="height:5000px"></div><a id="end" href="#">End</a><div style="height:5000px"></div>')`)
  const top = (): Promise<number> => page.evaluate<number>('scrollY')
  await acting.act([{ type: 'scroll', dy: 1_000 }])
  await waitFor('the page to move', async () => (await top()) === 1_000)
  const wheels = await eventsOf(page, 'wheel')
  assert.ok(wheels.length >= 5 && wheels.every(({ isTrusted }) => isTrusted))
  await acting.act([{ type: 'scroll', dy: -400 }])
  await waitFor('the page to move back', async () => (await top()) === 600)
  await acting.act([{ type: 'scroll', selector: '#end' }])
  assert.ok(await page.evaluate(`(() => { const { top, bottom } = end.getBoundingClientRect(); return top >= 0 && bottom <= innerHeight })()`))
  // A click brings its element into the window by itself.
  await acting.act([{ type: 'click', selector: '#start' }])
  assert.equal((await eventsOf(page, 'click')).at(-1)?.target, 'start')
})

test('actions are as fast in a tab that is not in front', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open('/form')
  const timed = async (text: string): Promise<number> => {
    const started = Date.now()
    await acting.act([
      { type: 'type', selector: '#name', text },
      { type: 'click', selector: '#agree' },
      { type: 'scroll', dy: 300 },
    ])
    return Date.now() - started
  }
  /** The fastest of three, because a busy computer now and then holds one up. */
  const fastest = async (text: string): Promise<number> => Math.min(await timed(text), await timed(text), await timed(text))
  // Measured against the same actions in front, because a slow computer is slow in both.
  const front = await fastest('before')
  // Each tab of an agent has a window of its own. One that the page opens comes into the same window, in front.
  await page.evaluate(`void window.open('/')`)
  await acting.otherTabs(1)
  const behind = await fastest('behind')
  // A tab that the browser draws once a second takes many times as long.
  assert.ok(behind < 2 * front + 2_000, `${behind} ms behind, ${front} ms in front`)
  assert.equal(await page.evaluate(value('name')), 'behind')
})

test('a list of actions on a page whose script loops gives 504 and the tab is closed', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open('/form')
  // One action first. A page that has just opened can take longer to stand still than this call has, and
  // then the click would end before the page gets it.
  await acting.act([{ type: 'click', selector: '#agree' }])
  await page.evaluate(`document.getElementById('start').addEventListener('mousedown', () => { for (;;); })`)
  const { tabId, index } = await acting.fails(504, 'timeout', [{ type: 'click', selector: '#start' }], { timeoutMs: 2_000 })
  assert.deepEqual([tabId, index], [undefined, 0])
  assert.deepEqual(await acting.agent.tabs('work'), [])
})

test('a choice in a list on a page whose script loops gives 504 and the tab is closed', async (t) => {
  // The library gives up on the choice after this time. The call has more, so what the engine does then counts.
  const acting = await startActing(t, { readyMs: 2_000 })
  const page = await acting.open('/form')
  // As for the click above.
  await acting.act([{ type: 'click', selector: '#agree' }])
  await page.evaluate(`document.getElementById('size').addEventListener('change', () => { for (;;); })`)
  const { tabId, index } = await acting.fails(504, 'timeout', [{ type: 'select', selector: '#size', value: 'm' }], { timeoutMs: 5_000 })
  assert.deepEqual([tabId, index], [undefined, 0])
  assert.deepEqual(await acting.agent.tabs('work'), [])
})

test('a client that goes away stops the typing and the next call starts clean', async (t) => {
  const acting = await startActing(t, { pace: 1 })
  const page = await acting.open('/form')
  const client = new AbortController()
  const body = { actions: [{ type: 'type', selector: '#name', text: 'x'.repeat(200) }] }
  const call = acting.agent.call('POST', `/tabs/${acting.tabId}/actions`, { body, signal: client.signal })
  await waitFor('the first keys', async () => (await eventsOf(page, 'keydown')).length > 3)
  client.abort()
  await assert.rejects(call)
  await acting.act([{ type: 'type', selector: '#notes', text: 'next' }])
  const typed = await page.evaluate<string>(value('name'))
  assert.ok(typed.length < 100, `${typed.length}`)
  await sleep(200)
  assert.equal(await page.evaluate(value('name')), typed)
  assert.equal(await page.evaluate(value('notes')), 'next')
})

test('nothing a call carries and nothing of the page is in the log', async (t) => {
  const acting = await startActing(t, { readyMs: 2_000 })
  const page = await acting.open('/form?secret-marker')
  await page.evaluate(`document.title = 'secret-marker'; document.getElementById('name').id = 'secret-marker'`)
  const log = captureLog(t)
  await page.fill('#secret-marker', 'secret-marker')
  await acting.content()
  await acting.act([{ type: 'type', selector: '#secret-marker', text: 'secret-marker' }, { type: 'wait', selector: '#secret-marker' }])
  for (const [status, code, action] of [
    [404, 'element_not_found', { type: 'click', selector: '#none, secret-marker' }],
    [404, 'element_not_found', { type: 'click', ref: 'secret-marker' }],
    [400, 'bad_request', { type: 'click', selector: 'secret-marker[' }],
    [400, 'bad_request', { type: 'press', key: 'secret-marker' }],
    [400, 'bad_request', { type: 'select', selector: '#size', label: 'secret-marker' }],
    [400, 'bad_request', { type: 'type', selector: '#secret-marker', text: 'secret-marker\n' }],
    [400, 'bad_request', { type: 'click', selector: '#covered', 'secret-marker': 1 }],
    [400, 'bad_request', { type: 'click', selector: '#covered' }],
  ] as const) {
    const failure = acting.fails(status, code, [action])
    // The last one finds the button, so the user is asked about the text first.
    if (action.type === 'click' && action.selector === '#covered' && !('secret-marker' in action)) await acting.answer(await acting.question(), true)
    const { message } = await failure
    assert.ok(!message.includes('secret-marker'), message)
  }
  assert.match(log(), /route=\/v1\/tabs\/:id\/actions status=200/)
  assert.ok(!log().includes('secret-marker'), log())
})
