import assert from 'node:assert/strict'
import { mkdirSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import type { EngineConfig } from '../../src/engine.ts'
import type { Limits } from '../../src/limits.ts'
import type { Acting } from '../helpers/acting.ts'
import { startActing } from '../helpers/acting.ts'
import { tempDir } from '../helpers/cleanup.ts'
import { captureLog } from '../helpers/log.ts'
import type { Page } from '../helpers/user.ts'
import { waitFor } from '../helpers/wait.ts'

interface Setup {
  acting: Acting
  page: Page
  folder: string
  /** A file of 11 bytes. */
  path: string
  upload: { type: string; selector: string; path: string }
}

async function setup(t: TestContext, limits: Partial<Limits> = {}, config: Partial<EngineConfig> = {}): Promise<Setup> {
  const acting = await startActing(t, limits, config)
  const page = await acting.open('/upload?secret-query')
  const folder = tempDir(t)
  const path = join(folder, 'path-marker.txt')
  writeFileSync(path, 'hello world')
  return { acting, page, folder, path, upload: { type: 'upload', selector: '#file', path } }
}

/** The ref of the file input once its frame is there. */
async function waitForInput(acting: Acting): Promise<string> {
  let ref: string | undefined
  await waitFor('the file input', async () => {
    ref = /button "Choose File" \[ref=(\w+)\]/.exec((await acting.content()).snapshot)?.[1]
    return ref !== undefined
  })
  return ref ?? ''
}

const attached = (page: Page): Promise<number> => page.evaluate<number>(`document.getElementById('file').files.length`)

test('an upload is asked about with the setting off and the site gets the file after Allow', async (t) => {
  const { acting, page, folder, path, upload } = await setup(t)
  await acting.engine.ok({ type: 'profiles.update', profileId: acting.profileId, askBeforeSubmit: false })
  const log = captureLog(t)
  const link = join(folder, 'link.txt')
  symlinkSync(path, link)
  const call = acting.act([{ ...upload, path: link }])
  const question = await acting.question()
  const target = `${acting.site.url}/upload`
  assert.deepEqual(question, {
    ...question,
    kind: 'upload',
    profileId: acting.profileId,
    profileName: 'work',
    url: target,
    summary: { path, size: 11, target },
  })
  assert.deepEqual(acting.engine.state.approvals.map(({ requestId }) => requestId), [question.requestId])
  await sleep(200)
  assert.equal(await attached(page), 0)
  await acting.answer(question, true)
  assert.deepEqual((await call).results, [{ type: 'upload' }])
  assert.equal(await attached(page), 1)
  // The next one is a new question.
  const again = acting.fails(403, 'approval_denied', [upload])
  await acting.answer(await acting.question(1), false)
  await again

  assert.equal((await acting.act([{ type: 'click', selector: '#send' }])).title, 'Uploaded')
  assert.equal(await page.innerText('#file'), 'path-marker.txt 11')
  assert.deepEqual(acting.site.posts.map(({ path }) => path), ['/uploaded'])
  assert.ok(!log().includes('marker') && !log().includes(folder), log())
})

test('the question about a file input in a frame names the frame and the page', async (t) => {
  const { acting, page, path } = await setup(t)
  await page.evaluate(`document.body.innerHTML = '<iframe src="/upload?secret-query"></iframe>'; history.pushState(null, '', '/around?secret-query')`)
  const input = await waitForInput(acting)
  const call = acting.fails(409, 'approval_stale', [{ type: 'upload', ref: input, path }])
  const question = await acting.question()
  assert.equal(question.url, `${acting.site.url}/around`)
  assert.deepEqual(question.summary, { path, size: 11, target: `${acting.site.url}/upload`, page: `${acting.site.url}/around` })
  await page.frames()[1]?.evaluate(`history.pushState(null, '', '/other')`)
  await acting.answer(question, true)
  await call
})

test('nothing is attached after Deny and after no answer', async (t) => {
  const { acting, page, upload } = await setup(t, { approvalMs: 300 })
  const denied = acting.fails(403, 'approval_denied', [{ type: 'wait', ms: 1 }, upload])
  await acting.answer(await acting.question(), false)
  assert.deepEqual([(await denied).index, await attached(page)], [1, 0])
  assert.equal((await acting.fails(408, 'approval_timeout', [upload])).tabId, acting.tabId)
  assert.equal(await attached(page), 0)
})

test('a file that must not be uploaded is refused without a question', async (t) => {
  const { acting, page, folder, path, upload } = await setup(t, { uploadBytes: 1024 * 1024 })
  const [large, link, linkedFolder, inside] = ['large', 'link', 'linked', 'inside'].map((name) => join(folder, name)) as [string, string, string, string]
  writeFileSync(large, Buffer.alloc(1024 * 1024 + 1))
  const secret = join(acting.dataDir, 'profiles.json')
  symlinkSync(secret, link)
  symlinkSync(acting.dataDir, linkedFolder)
  mkdirSync(inside)
  const cases: Array<[string, RegExp]> = [
    ['path-marker.txt', /must be absolute/],
    ['~/path-marker.txt', /must be absolute/],
    [join(folder, 'missing'), /no file at this path/],
    [inside, /not a file/],
    [large, /larger than 1 MB/],
    [secret, /data folder/],
    [`${acting.dataDir}/../${basename(acting.dataDir)}/profiles.json`, /data folder/],
    [link, /data folder/],
    [join(linkedFolder, 'profiles.json'), /data folder/],
  ]
  for (const [path, reason] of cases) {
    const { message } = await acting.fails(400, 'bad_request', [{ ...upload, path }])
    assert.match(message, reason)
    assert.ok(!message.includes(folder) && !message.includes(acting.dataDir))
  }
  const other = await acting.fails(400, 'bad_request', [{ type: 'upload', selector: '#text', path }])
  assert.match(other.message, /not a file input/)
  assert.ok(!acting.engine.messages.some(({ type }) => type === 'approval.request'))
  assert.equal(await attached(page), 0)
})

const changes: Array<[string, (setup: Setup) => unknown]> = [
  ['the file has another size', ({ path }) => writeFileSync(path, 'something else')],
  ['the file has another content of the same size', ({ path }) => {
    writeFileSync(path, 'HELLO WORLD')
    utimesSync(path, new Date(), new Date(Date.now() + 5_000))
  }],
  ['the page is another one', ({ page, acting }) => page.goto(`${acting.site.url}/upload?other`)],
  ['the page changed its address by itself', ({ page }) => page.evaluate(`history.pushState(null, '', '/other')`)],
  ['the page was loaded again', ({ page }) => page.reload()],
]
for (const [what, change] of changes) {
  test(`an answer is worth nothing when ${what}`, async (t) => {
    const all = await setup(t)
    const { acting, upload } = all
    const call = acting.fails(409, 'approval_stale', [upload])
    const question = await acting.question()
    await change(all)
    await acting.answer(question, true)
    assert.equal((await call).tabId, acting.tabId)
    assert.equal(await attached(all.page), 0)
  })
}

test('an answer is worth nothing when a link points to another file', async (t) => {
  const { acting, page, folder, upload } = await setup(t)
  const [other, link, moved] = ['other', 'link', 'moved'].map((name) => join(folder, name)) as [string, string, string]
  mkdirSync(other)
  mkdirSync(moved)
  for (const place of [other, moved]) writeFileSync(join(place, 'file'), 'hello world')
  symlinkSync(other, link)
  const call = acting.fails(409, 'approval_stale', [{ ...upload, path: join(link, 'file') }])
  const question = await acting.question()
  assert.equal(question.summary.path, realpathSync(join(other, 'file')))
  rmSync(link)
  symlinkSync(moved, link)
  await acting.answer(question, true)
  await call
  assert.equal(await attached(page), 0)
})

test('the time the user takes does not count towards the time of the call', async (t) => {
  const { acting, page, upload } = await setup(t)
  const call = acting.act([upload], { timeoutMs: 1_500 })
  const question = await acting.question()
  await sleep(2_000)
  await acting.answer(question, true)
  await call
  assert.equal(await attached(page), 1)
})

test('a question ends with its client and with its tab', async (t) => {
  const { acting, page, upload } = await setup(t)
  const reasons = (): string[] => acting.engine.messages.flatMap((message) => (message.type === 'approval.closed' ? [message.reason] : []))
  const client = new AbortController()
  const gone = acting.agent.call('POST', `/tabs/${acting.tabId}/actions`, { body: { actions: [upload] }, signal: client.signal })
  await acting.question()
  client.abort()
  await assert.rejects(gone)
  // The next call on the tab asks again.
  const closed = acting.fails(404, 'tab_not_found', [upload])
  await acting.question(1)
  assert.deepEqual(reasons(), ['client_gone'])
  assert.equal(await attached(page), 0)
  await acting.agent.call('DELETE', `/tabs/${acting.tabId}`)
  await closed
  assert.deepEqual(reasons(), ['client_gone', 'tab_closed'])
  assert.deepEqual(acting.engine.state.approvals, [])
})

test('two tabs of a profile can ask at the same time', async (t) => {
  const { acting, upload } = await setup(t)
  const calls = [acting.act([upload])]
  await acting.open('/upload')
  calls.push(acting.act([upload]))
  await acting.answer(await acting.question(1), true)
  await acting.answer(await acting.question(0), true)
  await Promise.all(calls)
})

for (const approve of ['allow', 'deny'] as const) {
  test(`with --approve=${approve} an upload is decided without a question`, async (t) => {
    const { acting, page, upload } = await setup(t, {}, { approve })
    if (approve === 'allow') await acting.act([upload])
    else await acting.fails(403, 'approval_denied', [upload])
    assert.equal(await attached(page), approve === 'allow' ? 1 : 0)
  })
}
