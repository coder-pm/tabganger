import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Limits } from '../../src/limits.ts'
import type { AttentionEntry } from '../../src/protocol.ts'
import type { Acting } from '../helpers/acting.ts'
import { startActing } from '../helpers/acting.ts'
import { tempDir } from '../helpers/cleanup.ts'
import { watchGuard } from '../helpers/guard.ts'
import { captureLog } from '../helpers/log.ts'
import { playServices, SERVICES } from '../helpers/services.ts'
import { waitFor } from '../helpers/wait.ts'
import { given } from '../site/server.ts'

/** Short times, so that a test does not wait for a person. The late looks come only where a test wants them. */
const TIMES: Partial<Limits> = { challengeGraceMs: 400, challengeLookMs: 50, challengeMs: 600, challengeLateLookMs: 60_000 }
const LONG = { challengeTimeoutMs: 20_000 }

const start = (t: TestContext, limits: Partial<Limits> = {}): Promise<Acting> => startActing(t, { ...TIMES, ...limits })
const entries = (acting: Acting): AttentionEntry[] => acting.engine.state.attention
const everMarked = (acting: Acting): boolean => acting.engine.states.some(({ attention }) => attention.length > 0)
const mark = (acting: Acting): Promise<AttentionEntry> => waitFor('an entry', () => entries(acting)[0])
const unmarked = (acting: Acting): Promise<true> => waitFor('the end of the entry', () => entries(acting).length === 0 || null)
const solve = (acting: Acting): Promise<unknown> => acting.page.evaluate('document.title = "Cleared"; document.getElementById("sign").remove()')
const touched = (acting: Acting): Promise<string | null> => acting.page.getAttribute('body', 'data-touched')
const inStatus = async (acting: Acting): Promise<unknown> => ((await acting.agent.call('GET', '/status')).body as { attention: unknown }).attention

/** An agent whose tab shows a challenge that a call has given up on. */
async function stuck(t: TestContext, limits: Partial<Limits> = {}, path = '/challenge'): Promise<Acting> {
  const acting = await start(t, limits)
  const body = { url: acting.site.url + path, challengeTimeoutMs: 0 }
  const { tabId } = await acting.agent.fails(409, 'challenge_required', 'POST', `/profiles/${acting.profileId}/tabs`, { body })
  assert.ok(tabId)
  acting.tabId = tabId
  return acting
}

test('each sign is found in a page and ordinary pages have none', async (t) => {
  const acting = await start(t, { challengeGraceMs: 1 })
  await acting.open('/')
  const signs = { title: 'cloudflare', script: 'cloudflare', form: 'cloudflare', recaptcha: 'recaptcha', perimeterx: 'perimeterx', blocked: 'blocked', generic: 'generic' }
  for (const [sign, kind] of Object.entries(signs)) {
    const body = { url: `${acting.site.url}/challenge?sign=${sign}`, challengeTimeoutMs: 0 }
    await acting.agent.fails(409, 'challenge_required', 'POST', `/tabs/${acting.tabId}/navigate`, { body })
    assert.equal(entries(acting)[0]?.challenge, kind, sign)
    await acting.agent.navigate(acting.tabId, acting.site.url)
    assert.deepEqual(entries(acting), [])
  }
  const states = acting.engine.states.length
  for (const path of ['/challenge/ordinary', '/challenge/jsd']) await acting.agent.navigate(acting.tabId, acting.site.url + path)
  assert.equal(acting.engine.states.length, states)
})

for (const by of ['script', 'page', 'form']) {
  test(`a challenge that passes by itself is not shown to the user (${by})`, async (t) => {
    const acting = await start(t, { challengeGraceMs: 10_000 })
    const url = `${acting.site.url}/challenge?ms=600&by=${by}`
    const opened = await acting.agent.openTab('work', url, { challengeTimeoutMs: 0 })
    assert.equal(opened.title, 'Cleared')
    assert.equal((await acting.agent.navigate(opened.id, url)).title, 'Cleared')
    assert.equal(everMarked(acting), false)
  })
}

test('the user solves a challenge and the call goes on', async (t) => {
  const acting = await start(t)
  const page = await acting.open('/')
  const shown = t.mock.method(page, 'bringToFront')
  const url = `${acting.site.url}/challenge?secret-query#secret`
  const call = acting.agent.navigate(acting.tabId, url, LONG)
  const entry = await mark(acting)
  assert.deepEqual(entry, {
    kind: 'challenge',
    challenge: 'cloudflare',
    profileId: acting.profileId,
    tabId: acting.tabId,
    url: `${acting.site.url}/challenge`,
    since: entry.since,
  })
  assert.ok(Math.abs(Date.now() - Date.parse(entry.since)) < 10_000)
  assert.deepEqual(await inStatus(acting), [entry])
  await waitFor('the window', () => shown.mock.callCount() > 0)
  await sleep(300)
  assert.deepEqual(entries(acting), [entry])
  await acting.page.evaluate(`location.replace('/challenge?sign=none')`)
  const tab = await call
  assert.deepEqual([tab.title, tab.url, tab.status], ['Cleared', `${acting.site.url}/challenge?sign=none`, 200])
  assert.deepEqual([entries(acting), await inStatus(acting)], [[], []])
  assert.equal(shown.mock.callCount(), 1)
})

test('a page to sign in after a challenge is found', async (t) => {
  const acting = await start(t)
  const body = { url: `${acting.site.url}/challenge`, ...LONG }
  const call = acting.agent.fails(409, 'login_required', 'POST', '/profiles/work/tabs', { body })
  await mark(acting)
  await acting.page.evaluate(`location.replace('/login')`)
  assert.ok((await call).tabId)
  assert.deepEqual(entries(acting), [])
})

test('nobody solves a challenge: the tab and its entry stay until the tab closes', async (t) => {
  const acting = await start(t)
  const started = Date.now()
  const { tabId, message } = await acting.agent.fails(409, 'challenge_required', 'POST', '/profiles/work/tabs', { body: { url: `${acting.site.url}/challenge` } })
  assert.ok(Date.now() - started >= 1_000, 'the grace time and the default wait')
  assert.match(message, /solve it in the browser window.*this tab/)
  assert.deepEqual((await acting.agent.tabs('work')).map(({ id }) => id), [tabId])
  assert.equal(entries(acting)[0]?.tabId, tabId)
  assert.equal((await acting.agent.call('DELETE', `/tabs/${tabId}`)).status, 204)
  assert.deepEqual([entries(acting), await inStatus(acting)], [[], []])
})

test('the entry goes with the browser and with the profile', async (t) => {
  const acting = await stuck(t)
  const { engine, profileId } = acting
  await engine.ok({ type: 'profile.close', profileId })
  assert.deepEqual(entries(acting), [])
  const body = { url: `${acting.site.url}/challenge`, challengeTimeoutMs: 0 }
  await acting.agent.fails(409, 'challenge_required', 'POST', '/profiles/work/tabs', { body })
  assert.equal(entries(acting).length, 1)
  await engine.ok({ type: 'profiles.delete', profileId })
  assert.deepEqual(entries(acting), [])
})

test('a tab that can not be shown does not end the call', async (t) => {
  const acting = await start(t)
  const page = await acting.open('/')
  const log = captureLog(t)
  t.mock.method(page, 'bringToFront', () => Promise.reject(new Error('secret-marker')))
  const call = acting.agent.navigate(acting.tabId, `${acting.site.url}/challenge`, LONG)
  await mark(acting)
  await waitFor('the log', () => log().includes('a tab with a challenge was not shown'))
  await solve(acting)
  assert.equal((await call).title, 'Cleared')
  assert.ok(!log().includes('secret-marker'))
})

test('two tabs can wait for the user at once', async (t) => {
  const acting = await start(t)
  const open = (sign: string) => acting.agent.openTab('work', `${acting.site.url}/challenge?sign=${sign}`, LONG)
  const calls = [open('title'), open('generic')]
  await waitFor('two entries', () => entries(acting).length === 2)
  assert.deepEqual(((await inStatus(acting)) as AttentionEntry[]).map(({ challenge }) => challenge).sort(), ['cloudflare', 'generic'])
  for (const page of acting.engine.context(acting.profileId).pages()) {
    if (page.url().includes('sign=')) await page.evaluate('document.title = "Cleared"; document.getElementById("sign").remove()')
  }
  assert.deepEqual((await Promise.all(calls)).map(({ title }) => title), ['Cleared', 'Cleared'])
  assert.deepEqual(entries(acting), [])
})

test('a capture in one call waits for the user', async (t) => {
  const acting = await start(t)
  const body = { url: `${acting.site.url}/challenge`, profile: 'work', format: 'png', ...LONG }
  const call = acting.agent.capture('/capture', body)
  await mark(acting)
  await solve(acting)
  assert.equal((await call).bytes.subarray(1, 4).toString(), 'PNG')
  assert.deepEqual([entries(acting), await acting.agent.tabs('work')], [[], []])
})

test('the tab of a capture in one call stays for the user and closes when nobody comes', async (t) => {
  const acting = await start(t, { challengeLateLookMs: 100, challengeLateMs: 2_000 })
  const body = { url: `${acting.site.url}/challenge`, profile: 'work', format: 'png', challengeTimeoutMs: 0 }
  const { tabId } = await acting.agent.fails(409, 'challenge_required', 'POST', '/capture', { body })
  assert.deepEqual((await acting.agent.tabs('work')).map(({ id }) => id), [tabId])
  assert.equal(entries(acting)[0]?.tabId, tabId)
  await unmarked(acting)
  await waitFor('the end of the tab', async () => (await acting.agent.tabs('work')).length === 0)
})

test('a page that stops to answer still counts as one with the challenge', async (t) => {
  const acting = await stuck(t, { challengeLateLookMs: 100 })
  const states = acting.engine.states.length
  await acting.page.evaluate(`setTimeout(() => { for (const end = Date.now() + 4000; Date.now() < end;); }, 0)`)
  await acting.agent.fails(409, 'challenge_required', 'GET', `/tabs/${acting.tabId}/content?challengeTimeoutMs=3000`)
  assert.equal(acting.engine.states.length, states)
  assert.equal(entries(acting).length, 1)
})

test('another tab stays open when nobody comes and the next call starts anew', async (t) => {
  const acting = await stuck(t, { challengeLateLookMs: 100, challengeLateMs: 500 })
  await unmarked(acting)
  await sleep(200)
  assert.deepEqual((await acting.agent.tabs('work')).map(({ id }) => id), [acting.tabId])
  await acting.agent.fails(409, 'challenge_required', 'GET', `/tabs/${acting.tabId}/content?challengeTimeoutMs=0`)
  assert.equal(entries(acting).length, 1)
})

test('without time for the user the call ends after the grace time', async (t) => {
  const acting = await start(t, { challengeMs: 60_000 })
  await acting.open('/')
  const started = Date.now()
  const body = { url: `${acting.site.url}/challenge`, challengeTimeoutMs: 0 }
  await acting.agent.fails(409, 'challenge_required', 'POST', `/tabs/${acting.tabId}/navigate`, { body })
  const took = Date.now() - started
  assert.ok(took >= 400 && took < 20_000, `${took} ms`)
  assert.equal(entries(acting).length, 1)
})

test('no call does anything in a page with a challenge', async (t) => {
  const acting = await stuck(t)
  // The mouse of the computer can be over the window. The browser tells the page about it now and then, always
  // at the same place. The engine goes from place to place.
  await acting.page.evaluate(`globalThis.places = new Set(); addEventListener('mousemove', ({ screenX, screenY }) => { places.add(screenX + ' ' + screenY) }, true)`)
  const others = async (): Promise<string> => ((await touched(acting)) ?? '').replace(/mousemove/g, '').trim()
  const before = await others()
  const none = { challengeTimeoutMs: 0 }
  const path = `/tabs/${acting.tabId}`
  const failures = [
    await acting.agent.fails(409, 'challenge_required', 'GET', `${path}/content?challengeTimeoutMs=0`),
    await acting.agent.fails(409, 'challenge_required', 'POST', `${path}/capture`, { body: { format: 'png', ...none } }),
    await acting.formFails(409, 'challenge_required', { fields: [{ selector: '#field', value: 'x' }], ...none }),
  ]
  for (const type of ['click', 'scroll', 'press', 'type']) {
    const target = { click: { selector: '#button' }, scroll: { dy: 100 }, press: { key: 'a' }, type: { selector: '#field', text: 'x' } }[type]
    const failure = await acting.fails(409, 'challenge_required', [{ type, ...target }], none)
    assert.deepEqual([failure.index, failure.results], [0, []])
    failures.push(failure)
  }
  assert.ok(failures.every(({ tabId }) => tabId === acting.tabId))
  assert.equal(await others(), before)
  const places = await acting.page.evaluate<string[]>('[...places]')
  assert.ok(places.length <= 1, places.join())
  assert.equal(entries(acting).length, 1)

  // Each of them goes on once the challenge is gone.
  await solve(acting)
  assert.match((await acting.content()).title, /Cleared/)
  assert.deepEqual(entries(acting), [])
  await acting.act([{ type: 'click', selector: '#button' }])
  assert.match((await touched(acting)) ?? '', /mousedown/)
})

test('content, a capture, a form and actions wait for the user too', async (t) => {
  const acting = await start(t, { challengeMs: 20_000 })
  const page = await acting.open('/challenge?sign=none')
  const calls: Array<() => Promise<unknown>> = [
    () => acting.content(),
    () => acting.agent.capture(`/tabs/${acting.tabId}/capture`, { format: 'pdf' }),
    () => acting.form({ fields: [{ selector: '#field', value: 'x' }] }),
    () => acting.act([{ type: 'click', selector: '#button' }]),
  ]
  for (const call of calls) {
    await page.goto(`${acting.site.url}/challenge`)
    const calling = call()
    await mark(acting)
    await solve(acting)
    await calling
    assert.deepEqual(entries(acting), [])
  }
})

test('a list of actions stops at the challenge that one of them leads to', async (t) => {
  const acting = await start(t)
  await acting.open('/challenge/door')
  const { index, results } = await acting.fails(409, 'challenge_required', [{ type: 'click', selector: '#go' }, { type: 'click', selector: '#button' }])
  assert.deepEqual([index, results?.map(({ type }) => type)], [1, ['click']])
  assert.doesNotMatch((await touched(acting)) ?? '', /mousedown/)
})

test('the guard of the forms does not hold what a challenge sends', async (t) => {
  const acting = await start(t, { challengeGraceMs: 200, challengeMs: 20_000 })
  await acting.open('/challenge/door')
  const answer = await acting.act([{ type: 'click', selector: '#soon' }, { type: 'wait', ms: 1 }])
  assert.deepEqual([answer.title, answer.results.length], ['Cleared', 2])
  assert.deepEqual([acting.questions, acting.site.posts.map(({ path }) => path)], [[], ['/challenge']])
  // It is back for the next action.
  await acting.page.goto(`${acting.site.url}/challenge?sign=title`)
  const call = acting.act([{ type: 'wait', ms: 1 }, { type: 'wait', ms: 1_500 }])
  await mark(acting)
  await acting.page.evaluate(`document.getElementById('sign').remove(); document.title = 'Cleared'; setTimeout(() => document.getElementById('pass').requestSubmit(), 1000)`)
  await acting.answer(await acting.question(), true)
  await call
})

test('the engine goes on looking after the call has ended', async (t) => {
  const acting = await stuck(t, { challengeLateLookMs: 100 })
  await sleep(300)
  assert.equal(entries(acting).length, 1)
  await solve(acting)
  await unmarked(acting)
  assert.equal((await acting.content()).title, 'Cleared')
})

test('the entry stays when the client goes away and goes when the challenge is solved', async (t) => {
  const acting = await start(t, { challengeLateLookMs: 100 })
  for (const [path, more] of [['/profiles/work/tabs', {}], ['/capture', { format: 'png', profile: 'work' }]] as const) {
    const client = new AbortController()
    const body = { url: `${acting.site.url}/challenge`, ...LONG, ...more }
    const call = acting.agent.call('POST', path, { body, signal: client.signal })
    const { tabId } = await mark(acting)
    client.abort()
    await assert.rejects(call, { name: 'AbortError' })
    await sleep(300)
    assert.deepEqual(entries(acting).map((entry) => entry.tabId), [tabId])
    await solve(acting)
    await unmarked(acting)
    assert.ok((await acting.agent.tabs('work')).some(({ id }) => id === tabId))
  }
})

test('the wait for a challenge does not count towards the time of the call', async (t) => {
  const acting = await start(t, { challengeGraceMs: 1_500 })
  await acting.open('/')
  const call = acting.agent.navigate(acting.tabId, `${acting.site.url}/challenge`, { timeoutMs: 3_000, ...LONG })
  await mark(acting)
  await sleep(3_000)
  await solve(acting)
  assert.equal((await call).title, 'Cleared')
})

test('the time for the user is one for all actions of a call', async (t) => {
  const acting = await stuck(t, { challengeGraceMs: 50 })
  const wait = { type: 'wait', ms: 1 }
  const call = acting.fails(409, 'challenge_required', [wait, { type: 'click', selector: '#go' }, wait], { challengeTimeoutMs: 5_000 })
  await sleep(4_000)
  await acting.page.evaluate(`location.replace('/challenge/door')`)
  const started = Date.now()
  assert.equal((await call).index, 2)
  assert.ok(Date.now() - started < 5_000, 'what the first wait has left')
})

test('a wait that the engine stop cuts off ends cleanly', async (t) => {
  const acting = await start(t)
  await acting.open('/')
  const body = { url: `${acting.site.url}/challenge`, ...LONG }
  const call = acting.agent.fails(503, 'shutting_down', 'POST', `/tabs/${acting.tabId}/navigate`, { body })
  await mark(acting)
  const stopping = acting.engine.engine.stop()
  // At once and not only when the browser has closed.
  assert.deepEqual(entries(acting), [])
  assert.equal(await stopping, true)
  await call
  assert.deepEqual(entries(acting), [])
  const states = acting.engine.states.length
  await sleep(300)
  assert.equal(acting.engine.states.length, states)
})

test('the time for the user is checked in every call', async (t) => {
  const acting = await start(t)
  await acting.open('/')
  const path = `/tabs/${acting.tabId}`
  for (const query of ['600001', '-1', '1.5', '', 'x', '1&challengeTimeoutMs=2']) {
    await acting.agent.fails(400, 'bad_request', 'GET', `${path}/content?challengeTimeoutMs=${query}`)
  }
  const { message } = await acting.agent.fails(400, 'bad_request', 'GET', `${path}/content?secret-marker=1`)
  assert.ok(!message.includes('secret-marker'))
  const url = acting.site.url
  const bodies: Record<string, object> = {
    [`${path}/navigate`]: { url },
    [`${path}/actions`]: { actions: [{ type: 'wait', ms: 1 }] },
    [`${path}/form`]: { fields: [{ selector: '#x', value: 'x' }] },
    [`${path}/capture`]: { format: 'png' },
    '/profiles/work/tabs': { url },
    '/capture': { url, format: 'png', profile: 'work' },
  }
  for (const [path, body] of Object.entries(bodies)) {
    for (const challengeTimeoutMs of [600_001, -1, 1.5, '1']) await acting.agent.fails(400, 'bad_request', 'POST', path, { body: { ...body, challengeTimeoutMs } })
  }
  assert.equal((await acting.agent.call('GET', `${path}/content?challengeTimeoutMs=600000`)).status, 200)
})

const NONE = { challengeTimeoutMs: 0 }
const TURNSTILE = SERVICES.Cloudflare
const SIGN = `document.title = 'Just a moment...'`
const UNSIGN = `document.title = 'Cleared'`
const WORDS = 'Words of an ordinary page. '.repeat(40)
const click = (selector: string): object => ({ type: 'click', selector })
const wait = (ms: number): object => ({ type: 'wait', ms })

/** Counts the events of these types that come while the page shows the sign. */
const counting = (...types: string[]): string =>
  `<script>for (const type of ${JSON.stringify(types)}) addEventListener(type, () => { if (document.title.startsWith('Just')) document.body.dataset.count = Number(document.body.dataset.count ?? 0) + 1 }, true)</script>`
const counted = async (acting: Acting): Promise<number> => Number((await acting.page.getAttribute('body', 'data-count')) ?? 0)

test('a short page to log in with the box of Cloudflare can be used, also once the box is solved', async (t) => {
  const acting = await start(t)
  await playServices(acting, `<button onclick="document.body.textContent = 'Success'">Box</button>`)
  const page = await acting.open(given(`<h1>Log in</h1><form><input id="user" aria-label="User"><input type="password"><iframe src="${TURNSTILE}" width="300" height="65"></iframe><button>Log in</button></form>`))
  for (let n = 0; n < 2; n++) {
    await acting.content()
    await acting.form({ fields: [{ selector: '#user', value: 'x' }] })
    await acting.agent.capture(`/tabs/${acting.tabId}/capture`, { format: 'png', fullPage: false })
    if (n === 0) await page.frames()[1]?.click('button')
  }
  assert.equal(await page.frames()[1]?.textContent('body'), 'Success')
  assert.equal(everMarked(acting), false)
})

test('the box of Cloudflare on a page without fields counts until it has its answer', async (t) => {
  const acting = await start(t)
  await playServices(acting, '<p>Box</p>')
  const url = acting.site.url + given(`<h1>One more step</h1><iframe src="${TURNSTILE}" width="300" height="65"></iframe><input type="hidden" name="cf-turnstile-response">`)
  const call = acting.agent.navigate(acting.tabId, url, LONG)
  assert.equal((await mark(acting)).challenge, 'cloudflare')
  await acting.page.evaluate(`document.querySelector('[name=cf-turnstile-response]').value = 'secret-marker'`)
  await call
  assert.deepEqual(entries(acting), [])
  assert.ok(!JSON.stringify(await acting.content()).includes('secret-marker'))
})

test('ordinary pages with a part of a sign are none', async (t) => {
  const acting = await start(t)
  await acting.open('/')
  const human = '<p>Verify you are human</p>'
  const pages = {
    'a long page with a form of that name': `<p>${WORDS}</p><form id="challenge-form">Try it</form>`,
    'a hidden form of that name': '<form id="challenge-form" hidden>Try it</form>',
    'a long page with the title': `<p>${WORDS}</p><script>${SIGN}</script>`,
    'a text field': `${human}<input>`,
    'a check box': `${human}<input type="checkbox">`,
    'a text area': `${human}<textarea></textarea>`,
    'a list': `${human}<select><option>One</option></select>`,
    'an editable element': `${human}<div contenteditable>Text</div>`,
    'a field in a shadow root': `${human}<div id="host"></div><script>document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<input>'</script>`,
  }
  for (const [what, body] of Object.entries(pages)) {
    const answer = await acting.agent.call('POST', `/tabs/${acting.tabId}/navigate`, { body: { url: acting.site.url + given(body), ...NONE } })
    assert.equal(answer.status, 200, what)
  }
  assert.equal(everMarked(acting), false)
  // These are no fields that a visitor sees.
  const url = acting.site.url + given(`${human}<input type="hidden"><input type="submit"><input style="display:none"><textarea hidden></textarea><p contenteditable="false">Text</p>`)
  await acting.agent.fails(409, 'challenge_required', 'POST', `/tabs/${acting.tabId}/navigate`, { body: { url, ...NONE } })
})

test('a form is not filled any further when a field leads to a challenge', async (t) => {
  const acting = await start(t)
  const fields = [{ selector: '#a', value: 'x' }, { selector: '#b', value: 'second' }, { selector: '#c', value: true }]
  const body = given(`${counting('mousedown', 'keydown')}<form method="post" action="/posted"><input id="a" oninput="${SIGN}"><input id="b"><input id="c" type="checkbox"><button>Send</button></form>`)
  await acting.open(body)
  const { index } = await acting.formFails(409, 'challenge_required', { fields, submit: true, ...NONE })
  assert.deepEqual([index, await counted(acting), entries(acting).length], [1, 0, 1])

  // Solved in time, the call goes on.
  await acting.open(body)
  const call = acting.form({ fields, ...LONG })
  await waitFor('the entry of this tab', () => entries(acting).some(({ tabId }) => tabId === acting.tabId))
  await acting.page.evaluate(UNSIGN)
  assert.equal((await call).submitted, false)
  assert.deepEqual([await acting.page.inputValue('#b'), await acting.page.isChecked('#c'), await counted(acting)], ['second', true, 0])
})

test('a form is not sent when its last field leads to a challenge', async (t) => {
  const acting = await start(t)
  await acting.open(given(`<form method="post" action="/posted"><input id="a" oninput="${SIGN}"><button>Send</button></form>`))
  await acting.formFails(409, 'challenge_required', { fields: [{ selector: '#a', value: 'x' }], submit: true, ...NONE })
  assert.deepEqual([acting.questions, acting.site.posts], [[], []])
})

for (const [what, action] of [
  ['a click', click('#send')],
  ['a key', { type: 'press', key: 'Enter' }],
] as const) {
  test(`a challenge that comes while the user is asked holds up ${what}`, async (t) => {
    const acting = await start(t)
    await acting.open(given(`${counting('mousedown', 'keydown')}<form method="post" action="/posted"><input name="a" value="v"><button id="send">Send</button></form>`))
    // Not with `autofocus`: a browser can take a moment for it and a key that comes before goes nowhere.
    await acting.page.focus('[name="a"]')
    const asked = acting.fails(409, 'challenge_required', [wait(1), action], NONE)
    const question = await acting.question()
    await acting.page.evaluate(SIGN)
    await acting.answer(question, true)
    const { index, results } = await asked
    assert.deepEqual([index, results?.length, await counted(acting), acting.site.posts], [1, 1, 0, []])

    // Solved in time, the action goes on. The user is asked again, because the page was out of the hands of the engine.
    await acting.page.evaluate(UNSIGN)
    const call = acting.act([action], LONG)
    const second = await acting.question(1)
    await acting.page.evaluate(SIGN)
    await acting.answer(second, true)
    await mark(acting)
    await acting.page.evaluate(UNSIGN)
    await acting.answer(await acting.question(2), true)
    assert.equal((await call).results[0]?.submitted, true)
    assert.deepEqual(acting.site.posts.map(({ body }) => body), ['a=v'])
  })
}

test('a challenge that comes while the user is asked holds up the button of a script and an upload', async (t) => {
  const acting = await start(t)
  await acting.open(given(`${counting('mousedown')}<form><input id="a"><button id="go" type="button">Go</button></form>`))
  const sending = acting.formFails(409, 'challenge_required', { fields: [{ selector: '#a', value: 'x' }], submit: { selector: '#go' }, ...NONE })
  const question = await acting.question()
  await acting.page.evaluate(SIGN)
  await acting.answer(question, true)
  await sending
  assert.equal(await counted(acting), 0)

  const path = join(tempDir(t), 'file.txt')
  writeFileSync(path, 'x')
  await acting.open('/upload')
  const uploading = acting.fails(409, 'challenge_required', [{ type: 'upload', selector: '#file', path }], NONE)
  const upload = await acting.question(1)
  await acting.page.evaluate(SIGN)
  await acting.answer(upload, true)
  await uploading
  assert.equal(await acting.page.evaluate(`document.getElementById('file').files.length`), 0)
})

test('a long text and a long scroll stop when a challenge appears', async (t) => {
  const acting = await start(t, { pace: 0.3 })
  const text = 'x'.repeat(100)
  const typing = given(`${counting('keydown')}<input id="a"><script>addEventListener('keydown', () => setTimeout(() => { if (!window.once) { window.once = true; ${SIGN} } }, 100))</script>`)
  await acting.open(typing)
  await acting.fails(409, 'challenge_required', [{ type: 'type', selector: '#a', text }], NONE)
  assert.ok((await counted(acting)) < 15, `${await counted(acting)} keys`)
  const before = await counted(acting)
  await sleep(300)
  assert.equal(await counted(acting), before)

  await acting.open(typing)
  const call = acting.act([{ type: 'type', selector: '#a', text }], LONG)
  await waitFor('the entry of this tab', () => entries(acting).some(({ tabId }) => tabId === acting.tabId))
  // The user had the focus somewhere else.
  await acting.page.evaluate(`document.activeElement.blur(); ${UNSIGN}`)
  assert.equal((await call).results[0]?.differs, undefined)
  assert.equal(await acting.page.inputValue('#a'), text)

  await acting.open(given(`${counting('wheel')}<div style="height:30000px">Tall</div><script>addEventListener('wheel', () => setTimeout(() => { ${SIGN} }, 100))</script>`))
  await acting.fails(409, 'challenge_required', [{ type: 'scroll', dy: 20_000 }], NONE)
  assert.ok((await counted(acting)) < 15, `${await counted(acting)} turns`)
})

test('a capture stops to scroll when a challenge appears and goes on after it', async (t) => {
  const acting = await start(t)
  await acting.open(given(`${counting('wheel', 'scroll')}<div style="height:30000px">Tall</div><script>addEventListener('wheel', () => setTimeout(() => { if (!document.body.dataset.once) { document.body.dataset.once = 'yes'; ${SIGN} } }, 100))</script>`))
  const path = `/tabs/${acting.tabId}/capture`
  await acting.agent.fails(409, 'challenge_required', 'POST', path, { body: { format: 'png', ...NONE } })
  assert.ok((await counted(acting)) < 10, `${await counted(acting)} events`)
  // It did not go back to the top either.
  assert.ok((await acting.page.evaluate<number>('scrollY')) > 0)
  await acting.page.evaluate(`delete document.body.dataset.once; ${UNSIGN}`)
  const call = acting.agent.capture(path, { format: 'png', ...LONG })
  await waitFor('the sign', () => acting.page.getAttribute('body', 'data-once'))
  await sleep(600)
  await acting.page.evaluate(UNSIGN)
  assert.equal((await call).bytes.subarray(1, 4).toString(), 'PNG')
  assert.deepEqual([await acting.page.evaluate('scrollY'), entries(acting)], [0, []])
})

const ORDER = '<form id="order" method="post" action="/posted"><input type="hidden" name="order" value="buy"></form>'
const GRID = `document.body.insertAdjacentHTML('beforeend', '<iframe id=grid src=/recaptcha/api2/bframe style=width:400px;height:580px></iframe>')`

for (const allow of [true, false]) {
  test(`the user is asked about a form that comes with a picture task (${allow ? 'allowed' : 'denied'})`, async (t) => {
    const acting = await start(t, { challengeMs: 20_000 })
    await acting.open(given(`${ORDER}<button id="go" type="button" onclick="${GRID.replaceAll('"', '&quot;')}; setTimeout(() => order.requestSubmit(), 1500)">Go</button>`))
    const actions = [click('#go'), wait(1)]
    // The clock of the call stands still in the wait for the challenge and in the question inside of it.
    const call = allow ? acting.act(actions, { timeoutMs: 5_000 }) : acting.fails(403, 'approval_denied', actions)
    const question = await acting.question()
    assert.deepEqual(acting.site.posts, [])
    if (allow) await sleep(5_000)
    await acting.answer(question, allow)
    const answer = await call
    if (allow) assert.equal((answer as { results: Array<{ submitted?: true }> }).results[1]?.submitted, true)
    assert.deepEqual(acting.site.posts.map(({ body }) => body), allow ? ['order=buy'] : [])
  })
}

test('the guard goes back in when an ordinary page with a picture task follows a waiting page', async (t) => {
  const acting = await start(t, { challengeGraceMs: 200, challengeMs: 20_000 })
  await acting.open(given(`${ORDER}<button id="go" type="button" onclick="${SIGN}">Go</button>`))
  const call = acting.fails(403, 'approval_denied', [click('#go'), wait(1)])
  await mark(acting)
  // The picture task is there before the page stops to wait, or the engine sees a moment without any challenge.
  await acting.page.evaluate(GRID)
  const grid = await waitFor('the frame of the picture task', () => acting.page.frames().find((frame) => frame.url().includes('/recaptcha/api2/bframe')))
  await grid.waitForLoadState()
  const isGuarded = watchGuard(acting.page.mainFrame())
  await acting.page.evaluate(UNSIGN)
  await waitFor('the other kind', () => entries(acting)[0]?.challenge === 'recaptcha')
  await waitFor('the guard', isGuarded)
  await acting.page.evaluate(`document.getElementById('order').requestSubmit()`)
  await acting.answer(await acting.question(), false)
  await call
  assert.deepEqual(acting.site.posts, [])
})

test('a form that was held before the user gets the page is asked about', async (t) => {
  const acting = await start(t, { submitMs: 500, challengeMs: 20_000 })
  await acting.open(given(`${ORDER}<button id="go" type="button" onclick="${SIGN}; setTimeout(() => order.requestSubmit(), 300); setTimeout(() => { ${UNSIGN} }, 2500)">Go</button>`))
  const call = acting.fails(403, 'approval_denied', [click('#go'), wait(1)])
  await acting.answer(await acting.question(), false)
  await call
  assert.deepEqual(acting.site.posts, [])
})

test('the frames of the services never get the guard', async (t) => {
  const acting = await start(t)
  const posts = await playServices(acting, '<form method="post" action="/checked"><button>Check</button></form>')
  const page = await acting.open(given(`<p>${WORDS}</p><iframe src="https://newassets.hcaptcha.com/captcha/v1/x/static/hcaptcha.html#frame=checkbox" width="303" height="78"></iframe>`))
  const call = acting.act([wait(1), wait(2_000)])
  await sleep(700)
  await page.frames()[1]?.click('button')
  await waitFor('the post', () => posts.length === 1)
  await call
  assert.deepEqual([posts, acting.questions], [['/checked'], []])
})

test('the forms in a tab that the call has opened are free while the user is needed', async (t) => {
  const acting = await start(t, { challengeMs: 20_000 })
  const popup = given('<form method="post" action="/posted"><input name="u" value="user"><button id="send">Sign in</button></form>')
  await acting.open(given(`<button id="go" type="button" onclick="window.open('${popup}'); setTimeout(() => { ${SIGN} }, 50)">Go</button>`))
  const main = acting.page
  const call = acting.act([click('#go'), wait(1), { type: 'wait', selector: '#done' }])
  await mark(acting)
  const opened = acting.page
  assert.notEqual(opened, main)
  await opened.click('#send')
  await waitFor('the post', () => acting.site.posts.length === 1)
  assert.deepEqual(acting.questions, [])
  // After the wait the guard is back in both.
  const areGuarded = [main, opened].map((page) => watchGuard(page.mainFrame()))
  await opened.goto(acting.site.url + popup)
  await main.evaluate(UNSIGN)
  await waitFor('the end of the wait', () => entries(acting).length === 0)
  await waitFor('the guard in both', () => areGuarded.every((isGuarded) => isGuarded()))
  await opened.evaluate(`document.querySelector('form').requestSubmit()`)
  await acting.answer(await acting.question(), true)
  await waitFor('the second post', () => acting.site.posts.length > 1)
  await main.evaluate(`document.body.insertAdjacentHTML('beforeend', '<p id="done">Done</p>')`)
  await call
  assert.equal(acting.site.posts.length, 2)
})

test('a challenge page that never finishes loading is handed to the user', async (t) => {
  const acting = await start(t)
  await acting.open('/')
  const url = acting.site.url + given(`<script>${SIGN}</script><p>Checking</p><img src="/silent">`)
  const { tabId } = await acting.agent.fails(409, 'challenge_required', 'POST', '/profiles/work/tabs', { body: { url, timeoutMs: 5_000, ...NONE } })
  assert.equal(entries(acting)[0]?.tabId, tabId)
  await acting.agent.call('DELETE', `/tabs/${tabId}`)

  // The clock stands still, also when the wait is longer than the time of the call.
  const call = acting.agent.navigate(acting.tabId, url, { timeoutMs: 3_000, ...LONG })
  await mark(acting)
  await sleep(3_500)
  await acting.page.evaluate(`location.replace('/challenge?sign=none')`)
  assert.equal((await call).title, 'Cleared')
  assert.deepEqual(entries(acting), [])
})

test('the challenge of the page before does not hold up a slow navigation', async (t) => {
  const acting = await stuck(t, { challengeGraceMs: 100 })
  const { title } = await acting.agent.navigate(acting.tabId, `${acting.site.url}/slow?ms=5000`, NONE)
  assert.equal(title, 'Slow')
  assert.deepEqual(entries(acting), [])
})

test('the entry follows the page while a call waits and after it', async (t) => {
  const acting = await start(t, { challengeLateLookMs: 100 })
  await acting.open('/')
  const body = { url: `${acting.site.url}/challenge`, challengeTimeoutMs: 6_000 }
  const call = acting.agent.fails(409, 'challenge_required', 'POST', `/tabs/${acting.tabId}/navigate`, { body })
  const first = await mark(acting)
  const follows = async (path: string, challenge: string): Promise<void> => {
    await acting.page.goto(acting.site.url + path)
    await waitFor(`the entry for ${challenge}`, () => entries(acting)[0]?.challenge === challenge, 4_000)
    assert.deepEqual(entries(acting), [{ ...first, challenge, url: acting.site.url + path.replace(/\?.*/, '') }])
  }
  await follows(given('<p>Verify you are human</p>'), 'generic')
  await call
  await follows('/challenge?sign=perimeterx', 'perimeterx')
})
