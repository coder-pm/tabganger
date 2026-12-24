import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Limits } from '../../src/limits.ts'
import type { AttentionEntry } from '../../src/protocol.ts'
import type { Acting } from '../helpers/acting.ts'
import { startActing } from '../helpers/acting.ts'
import { captureLog } from '../helpers/log.ts'
import { waitFor } from '../helpers/wait.ts'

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
  // The mouse of the computer can be over the window.
  const before = await touched(acting)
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
  assert.equal(await touched(acting), before)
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
