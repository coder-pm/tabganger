import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Acting } from '../helpers/acting.ts'
import { startActing } from '../helpers/acting.ts'
import { tempDir } from '../helpers/cleanup.ts'
import { captureLog } from '../helpers/log.ts'
import { waitFor } from '../helpers/wait.ts'

type Line = Record<string, string>

const MARKER = 'zqmarker'

function linesOf({ dataDir }: Acting): Line[] {
  const file = join(dataDir, 'activity.log')
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').split('\n').slice(0, -1).map((line) => JSON.parse(line) as Line)
}

/** The lines without the time and the site, after this many of them have come. */
async function lines(acting: Acting, count: number): Promise<Line[]> {
  await waitFor(`${count} lines`, () => linesOf(acting).length >= count, 10_000).catch(() => {})
  // One too many would come at once.
  await sleep(100)
  return linesOf(acting).map(({ time, ...line }) => {
    assert.equal(new Date(time ?? '').toISOString(), time)
    if (line.url !== undefined) line.url = line.url.replace(acting.site.url, '')
    return line
  })
}

test('every call has its line', async (t) => {
  const acting = await startActing(t)
  const { agent, engine, site, profileId } = acting
  const base = { profileId, profile: 'work' }
  await engine.ok({ type: 'profile.open', profileId })
  await acting.open('/form?q=1')
  const { tabId } = acting
  const tab = { ...base, tabId }
  const file = join(tempDir(t), 'file.txt')
  writeFileSync(file, 'x')
  await agent.navigate(tabId, `${site.url}/form`)
  await acting.content()
  await acting.act([
    { type: 'click', selector: '#agree' },
    { type: 'type', selector: '#name', text: 'x' },
    { type: 'select', selector: '#size', value: 'm' },
    { type: 'scroll', dy: 10 },
    { type: 'press', key: 'Tab' },
    { type: 'wait', ms: 1 },
  ])
  await acting.fails(404, 'element_not_found', [{ type: 'wait', ms: 1 }, { type: 'click', selector: '#none' }, { type: 'wait', ms: 1 }])
  await acting.form({ fields: [{ selector: '#name', value: 'x' }] })
  await acting.formFails(404, 'element_not_found', { fields: [{ selector: '#none', value: 'x' }] })
  await agent.capture(`/tabs/${tabId}/capture`, { format: 'png' })
  await agent.navigate(tabId, `${site.url}/upload`)
  const uploading = acting.act([{ type: 'upload', selector: '#file', path: file }])
  await acting.answer(await acting.question(), true)
  await uploading
  await agent.call('DELETE', `/tabs/${tabId}`)
  // No tab and no profile to write about.
  await agent.fails(404, 'tab_not_found', 'DELETE', `/tabs/${tabId}`)
  await agent.fails(404, 'profile_not_found', 'GET', '/profiles/nobody/tabs')
  const expected = [
    { ...base, action: 'browser.open', outcome: 'ok' },
    { ...tab, action: 'tab.open', url: '/form?q=…', outcome: 'ok' },
    { ...tab, action: 'navigate', url: '/form', outcome: 'ok' },
    { ...tab, action: 'content', url: '/form', outcome: 'ok' },
    ...['click', 'type', 'select', 'scroll', 'press', 'wait'].map((type) => ({ ...tab, action: `action.${type}`, url: '/form', outcome: 'ok' })),
    { ...tab, action: 'action.wait', url: '/form', outcome: 'ok' },
    { ...tab, action: 'action.click', url: '/form', outcome: 'element_not_found' },
    { ...tab, action: 'form.fill', url: '/form', outcome: 'ok' },
    { ...tab, action: 'form.fill', url: '/form', outcome: 'element_not_found' },
    { ...tab, action: 'capture', url: '/form', outcome: 'ok' },
    { ...tab, action: 'navigate', url: '/upload', outcome: 'ok' },
    { ...tab, action: 'approval.asked', url: '/upload', outcome: 'ok', kind: 'upload' },
    { ...tab, action: 'approval.allowed', url: '/upload', outcome: 'ok', kind: 'upload' },
    { ...tab, action: 'action.upload', url: '/upload', outcome: 'ok' },
    { ...tab, action: 'tab.close', url: '/upload', outcome: 'ok' },
  ]
  assert.deepEqual(await lines(acting, expected.length), expected)
})

test('a form that is sent, a capture in one call and the tabs that the engine closes have their lines', async (t) => {
  const acting = await startActing(t, { idleTabMs: 1_500 })
  const { agent, site, profileId } = acting
  const strip = (all: Line[]): Array<Array<string | undefined>> => all.map(({ action, outcome, url, kind, reason }) => [action, outcome, url, kind ?? reason])
  await acting.open('/submit')
  for (const allow of [false, true]) {
    const body = { fields: [{ selector: '#title', value: 'x' }], submit: true }
    const call = allow ? acting.form(body) : acting.formFails(403, 'approval_denied', body)
    await acting.answer(await acting.question(acting.questions.length), allow)
    await call
  }
  await waitFor('the end of the tab', async () => (await agent.tabs('work')).length === 0)
  const submits = [
    ['tab.open', 'ok', '/submit', undefined],
    ['form.fill', 'ok', '/submit', undefined],
    ['approval.asked', 'ok', '/submit', 'submit'],
    ['approval.denied', 'ok', '/submit', 'submit'],
    ['form.submit', 'approval_denied', '/submit', undefined],
    ['form.fill', 'ok', '/submit', undefined],
    ['approval.asked', 'ok', '/submit', 'submit'],
    ['approval.allowed', 'ok', '/submit', 'submit'],
    ['form.submit', 'ok', '/posted?to=…', undefined],
    ['tab.close', 'ok', '/posted?to=…', 'idle'],
  ]
  assert.deepEqual(strip(await lines(acting, submits.length)), submits)

  await agent.capture('/capture', { url: `${site.url}/`, profile: profileId, format: 'png' })
  await agent.fails(502, 'navigation_failed', 'POST', '/profiles/work/tabs', { body: { url: 'http://127.0.0.1:1/' } })
  const after = strip(await lines(acting, submits.length + 4)).slice(submits.length)
  assert.deepEqual(after, [
    ['capture', 'ok', '/', undefined],
    ['tab.close', 'ok', '/', 'capture'],
    ['tab.open', 'navigation_failed', 'chrome-error:', undefined],
    ['tab.close', 'ok', 'chrome-error:', 'error'],
  ])
})

test('profiles made, renamed and deleted through the API have their lines', async (t) => {
  const acting = await startActing(t)
  const { agent, engine } = acting
  const { profile } = (await agent.call('POST', '/profiles', { body: { name: 'lab-a' } })).body as { profile: { id: string } }
  await agent.fails(409, 'name_taken', 'PATCH', '/profiles/lab-a', { body: { name: 'work' } })
  const renaming = agent.call('PATCH', '/profiles/lab-a', { body: { name: 'lab-b' } })
  await acting.answer(await acting.question(), true)
  await renaming
  const denied = agent.fails(403, 'approval_denied', 'DELETE', '/profiles/lab-b')
  await acting.answer(await acting.question(1), false)
  await denied
  const deleting = agent.call('DELETE', '/profiles/lab-b')
  await acting.answer(await acting.question(2), true)
  await deleting
  // The user's own changes are not the agent's.
  await engine.ok({ type: 'profiles.rename', profileId: acting.profileId, name: 'home' })
  const line = (action: string, name: string, outcome = 'ok', kind?: string): Line => ({ profileId: profile.id, profile: name, action, outcome, ...(kind ? { kind } : {}) })
  assert.deepEqual(await lines(acting, 11), [
    line('profile.create', 'lab-a'),
    line('profile.rename', 'lab-a', 'name_taken'),
    line('approval.asked', 'lab-a', 'ok', 'profile.rename'),
    line('approval.allowed', 'lab-a', 'ok', 'profile.rename'),
    line('profile.rename', 'lab-b'),
    line('approval.asked', 'lab-b', 'ok', 'profile.delete'),
    line('approval.denied', 'lab-b', 'ok', 'profile.delete'),
    line('profile.delete', 'lab-b', 'approval_denied'),
    line('approval.asked', 'lab-b', 'ok', 'profile.delete'),
    line('approval.allowed', 'lab-b', 'ok', 'profile.delete'),
    line('profile.delete', 'lab-b'),
  ])
})

test('a challenge that is seen, given up and cleared has its lines', async (t) => {
  const acting = await startActing(t, { challengeGraceMs: 200, challengeLookMs: 50, challengeLateLookMs: 100, challengeLateMs: 1_000 })
  await acting.open('/')
  const { agent, site, tabId } = acting
  await agent.navigate(tabId, `${site.url}/challenge?ms=100`)
  await agent.fails(409, 'challenge_required', 'POST', `/tabs/${tabId}/navigate`, { body: { url: `${site.url}/challenge`, challengeTimeoutMs: 0 } })
  await acting.fails(409, 'challenge_required', [{ type: 'click', selector: '#button' }], { challengeTimeoutMs: 0 })
  await acting.page.evaluate(`location.replace('/challenge?sign=none')`)
  await waitFor('the end of the entry', () => acting.engine.state.attention.length === 0)
  const { tabId: captured } = await agent.fails(409, 'challenge_required', 'POST', '/capture', {
    body: { url: `${site.url}/challenge?sign=perimeterx`, profile: 'work', format: 'png', challengeTimeoutMs: 0 },
  })
  const seen = (await lines(acting, 11)).slice(1).map(({ action, outcome, tabId, challenge, reason }) => [action, outcome, tabId, challenge ?? reason])
  assert.deepEqual(seen, [
    ['challenge.seen', 'ok', tabId, 'cloudflare'],
    ['challenge.cleared', 'ok', tabId, 'cloudflare'],
    ['navigate', 'ok', tabId, undefined],
    ['challenge.seen', 'ok', tabId, 'cloudflare'],
    ['navigate', 'challenge_required', tabId, undefined],
    ['action.click', 'challenge_required', tabId, undefined],
    ['challenge.cleared', 'ok', tabId, 'cloudflare'],
    ['challenge.seen', 'ok', captured, 'perimeterx'],
    ['capture', 'challenge_required', captured, undefined],
    ['tab.close', 'ok', captured, 'challenge'],
  ])
})

test('nothing that was typed, sent, uploaded or pressed is in a log', async (t) => {
  // So small that the lines go over several files.
  const acting = await startActing(t, { activityMaxBytes: 1_500 })
  const { agent, engine, site, dataDir } = acting
  await engine.ok({ type: 'profiles.update', profileId: acting.profileId, askBeforeSubmit: false })
  const log = captureLog(t)
  let kept = ''
  // An old file is thrown away, so both are read after each part.
  const keep = async (): Promise<void> => {
    await sleep(100)
    for (const name of ['activity.log', 'activity.log.1']) if (existsSync(join(dataDir, name))) kept += readFileSync(join(dataDir, name), 'utf8')
  }
  const page = await acting.open(`/form?q=${MARKER}&${MARKER.slice(0, 3)}x=1#${MARKER}`)
  await page.evaluate(`document.title = '${MARKER}'; document.body.insertAdjacentHTML('beforeend', '<p id="${MARKER}">${MARKER}</p>')`)
  await acting.content()
  await acting.act([
    { type: 'type', selector: '#name', text: MARKER },
    { type: 'click', selector: `#${MARKER}` },
    { type: 'wait', selector: `#${MARKER}` },
  ])
  await keep()
  await acting.act([{ type: 'click', selector: '#name' }, ...[...'\u00a7\u20ac'].map((key) => ({ type: 'press', key }))])
  await acting.act([{ type: 'press', key: 'ArrowLeft' }])
  await acting.form({ fields: [{ selector: '#name', value: MARKER }, { selector: '#notes', value: MARKER }] })
  await acting.fails(404, 'element_not_found', [{ type: 'click', selector: `#${MARKER}-none` }])
  await acting.fails(400, 'bad_request', [{ type: 'select', selector: '#size', value: MARKER }])
  await keep()

  await page.goto(`${site.url}/given?body=${encodeURIComponent('<form method="get" action="/text"><input id="q" name="q"><input id="n" name="n" value="5"><button>Go</button></form>')}`)
  const sent = await acting.form({ fields: [{ selector: '#q', value: MARKER }], submit: true })
  assert.match(sent.url, new RegExp(`/text\\?q=${MARKER}&n=5$`))
  await acting.content()
  await keep()

  await agent.navigate(acting.tabId, `${site.url}/upload`)
  const file = join(tempDir(t), `${MARKER}.txt`)
  writeFileSync(file, MARKER)
  const uploading = acting.act([{ type: 'upload', selector: '#file', path: file }])
  await acting.answer(await acting.question(), true)
  await uploading
  await acting.fails(400, 'bad_request', [{ type: 'upload', selector: '#file', path: `${file}-none` }])
  await agent.fails(502, 'navigation_failed', 'POST', `/tabs/${acting.tabId}/navigate`, { body: { url: `http://127.0.0.1:1/${MARKER}` } })
  await keep()
  assert.ok(existsSync(join(dataDir, 'activity.log.1')))

  assert.match(kept, /"url":"[^"]*\/text\?q=…&n=…"/)
  assert.match(kept, /"action":"form\.submit"/)
  for (const text of [kept, log()]) {
    for (const secret of [MARKER, '\u00a7', '\u20ac', 'ArrowLeft', '#name', 'test-token']) assert.ok(!text.includes(secret), `${secret} in ${text}`)
  }
})

test('the activity log can not be uploaded', async (t) => {
  const acting = await startActing(t, { activityMaxBytes: 1 })
  await acting.open('/upload')
  await acting.content()
  for (const name of ['activity.log', 'activity.log.1']) {
    const path = join(acting.dataDir, name)
    await waitFor(name, () => existsSync(path))
    const { message } = await acting.fails(400, 'bad_request', [{ type: 'upload', selector: '#file', path }])
    assert.match(message, /data folder/)
  }
  assert.deepEqual(acting.questions, [])
})

test('a call whose client went away says so in its line', async (t) => {
  const acting = await startActing(t)
  await acting.open('/form')
  const before = (await lines(acting, 1)).length
  const client = new AbortController()
  const body = { actions: [{ type: 'wait', ms: 5_000 }] }
  const call = acting.agent.call('POST', `/tabs/${acting.tabId}/actions`, { body, signal: client.signal })
  await sleep(300)
  client.abort()
  await assert.rejects(call, { name: 'AbortError' })
  const after = await lines(acting, before + 1)
  assert.deepEqual(after.slice(before).map(({ action, outcome }) => [action, outcome]), [['action.wait', 'client_gone']])
})
