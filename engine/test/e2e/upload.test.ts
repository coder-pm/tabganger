import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, linkSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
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
import { swapping } from '../helpers/swap.ts'
import type { Page } from '../helpers/user.ts'
import { waitFor } from '../helpers/wait.ts'
import { given } from '../site/server.ts'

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

/** The error when the answer of the user is worth nothing. */
const STALE = 'The file or the page did not stay the same during this call, or the engine could not check that. This action uploaded nothing. Read the content again, then try again.'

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
  const second = join(folder, 'second')
  linkSync(secret, second)
  const cases: Array<[string, RegExp]> = [
    ['path-marker.txt', /must be absolute/],
    ['~/path-marker.txt', /must be absolute/],
    [join(folder, 'missing'), /no file at this path/],
    [inside, /not a file/],
    [large, /larger than 1 MB/],
    [secret, /data folder/],
    [`${acting.dataDir}/../${basename(acting.dataDir)}/profiles.json`, /data folder/],
    [link, /data folder/],
    [second, /more than one name.*upload the copy/],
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

/** Exact to the nanosecond, which no function of Node.js is. */
const copyTime = (from: string, to: string): unknown => execFileSync('touch', ['-r', from, to])

const changes: Array<[string, (setup: Setup) => unknown]> = [
  ['the file has another size', ({ path }) => writeFileSync(path, 'something else')],
  ['the file has another content of the same size', ({ path }) => {
    writeFileSync(path, 'HELLO WORLD')
    utimesSync(path, new Date(), new Date(Date.now() + 5_000))
  }],
  ['another file of the same size and time has its name', ({ folder, path }) => {
    const other = join(folder, 'other')
    writeFileSync(other, 'HELLO WORLD')
    copyTime(path, other)
    renameSync(other, path)
  }],
  ['the file has other bytes and the same size and time', ({ folder, path }) => {
    const time = join(folder, 'time')
    writeFileSync(time, '')
    copyTime(path, time)
    writeFileSync(path, 'HELLO WORLD')
    copyTime(time, path)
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

/** What the page does with the input while the user is asked. */
const inputChanges: Array<[string, string]> = [
  ['is gone', `file.remove()`],
  ['was replaced', `file.outerHTML = '<input id="file" type="file" name="file">'`],
  ['is in another frame', `document.getElementById('other').contentDocument.body.append(file)`],
  ['is a text field', `file.type = 'text'`],
  ['is disabled', `file.disabled = true`],
  ['is in a disabled group', `{ const group = document.createElement('fieldset'); group.disabled = true; file.before(group); group.append(file) }`],
]
test('an answer is worth nothing when the input changed', async (t) => {
  const { acting, upload } = await setup(t)
  for (const [what, change] of inputChanges) {
    await t.test(what, async () => {
      const page = await acting.open('/upload')
      await page.evaluate(`document.body.insertAdjacentHTML('beforeend', '<iframe id="other"></iframe>')`)
      const call = acting.fails(409, 'approval_stale', [upload])
      const question = await acting.question(acting.questions.length)
      await page.evaluate(`{ const file = document.getElementById('file'); window.file = file; ${change} }`)
      await acting.answer(question, true)
      assert.equal((await call).message, STALE)
      assert.equal(await page.evaluate(`window.file.files?.length ?? 0`), 0)
      assert.equal(await page.evaluate(`document.getElementById('file')?.files?.length ?? 0`), 0)
    })
  }
  assert.deepEqual(copiesOf(acting), [])
})

test('an upload that fails after the same file went to another input speaks only of its own action', async (t) => {
  const { acting, path } = await setup(t)
  const sends = `document.getElementById('a').onchange = (event) => fetch('/posted', { method: 'POST', body: event.target.files[0] })`
  const page = await acting.open(given(`<input id="a" type="file"><input id="b" type="file"><script>${sends}</script>`))
  const call = acting.fails(409, 'approval_stale', [{ type: 'upload', selector: '#a', path }, { type: 'upload', selector: '#b', path }])
  await acting.answer(await acting.question(), true)
  const question = await acting.question(1)
  await page.evaluate(`document.getElementById('b').remove()`)
  await acting.answer(question, true)
  const { message, index, mayHaveSent } = await call
  assert.equal(message, `${STALE} This call may have sent data to the site before that. Read the content of the page before you repeat anything.`)
  assert.deepEqual([index, mayHaveSent, acting.site.posts.map(({ body }) => body)], [1, true, ['hello world']])
})

/** Makes the page read the file as soon as it has one and then do something with the input. */
const reads = (script: string, event = 'change'): string => `{
  window.seen = null
  const file = document.getElementById('file')
  file.addEventListener('${event}', async () => {
    const [given] = file.files
    window.seen = given && { name: given.name, size: given.size }
    ${script}
    window.text = await given?.text()
  })
}`
const FILE = { name: 'path-marker.txt', size: 11 }

const afterwards: Array<[string, string, string?]> = [
  ['empties the input', `file.value = ''`],
  ['empties the input at the first event', `file.value = ''`, 'input'],
  ['replaces the input', `file.outerHTML = '<input id="file" type="file" name="file">'`],
  ['removes the input', `file.remove()`],
]
test('an upload is a success when the page takes the file and changes the input at once', async (t) => {
  const { acting, upload } = await setup(t)
  for (const [what, script, event] of afterwards) {
    await t.test(`and ${what}`, async () => {
      const page = await acting.open('/upload')
      await page.evaluate(reads(script, event))
      const call = acting.act([upload])
      await acting.answer(await acting.question(acting.questions.length), true)
      assert.deepEqual((await call).results, [{ type: 'upload' }])
      assert.deepEqual(await page.evaluate(`window.seen`), FILE)
      await waitFor('the content', () => page.evaluate<boolean>(`window.text === 'hello world'`))
      assert.equal(await page.evaluate(`document.getElementById('file')?.files.length ?? 0`), 0)
    })
  }
})

test('an upload is a success when the page sends its form at once', async (t) => {
  const { acting, page, upload } = await setup(t)
  await acting.engine.ok({ type: 'profiles.update', profileId: acting.profileId, askBeforeSubmit: false })
  await page.evaluate(`document.getElementById('file').addEventListener('change', (event) => event.target.form.submit())`)
  const call = acting.act([upload])
  await acting.answer(await acting.question(), true)
  assert.equal((await call).title, 'Uploaded')
  assert.equal(await page.innerText('#file'), 'path-marker.txt 11')
})

test('an event that a script makes up does not count as the file', async (t) => {
  const { acting, page, upload } = await setup(t)
  await page.evaluate(`{ const file = document.getElementById('file'); setInterval(() => file.dispatchEvent(new Event('input', { bubbles: true })), 0) }`)
  const call = acting.act([upload])
  await acting.answer(await acting.question(), true)
  await call
  assert.equal(await attached(page), 1)
})

test('a file input in a shadow root inside of another one gets the file', async (t) => {
  const { acting, page, path } = await setup(t)
  await page.evaluate(`{
    document.body.innerHTML = '<div id="host"></div>'
    const outer = document.getElementById('host').attachShadow({ mode: 'open' })
    outer.innerHTML = '<div></div>'
    const inner = outer.firstChild.attachShadow({ mode: 'open' })
    inner.innerHTML = '<input type="file">'
    const file = inner.firstChild
    file.onchange = () => { window.seen = file.files[0].name; file.value = '' }
  }`)
  const call = acting.act([{ type: 'upload', ref: await waitForInput(acting), path }])
  await acting.answer(await acting.question(), true)
  await call
  assert.equal(await page.evaluate(`window.seen`), FILE.name)
})

test('an upload is no success when the page takes the input away before it has the file', async (t) => {
  const { acting, upload } = await setup(t)
  /** Runs the script when the engine has looked at the input for the last time. */
  const openWith = async (script: string): Promise<void> => {
    const page = await acting.open('/upload')
    await page.evaluate(`document.body.insertAdjacentHTML('beforeend', '<iframe id="other"></iframe>')`)
    const frame = page.mainFrame()
    const evaluate = frame.evaluate.bind(frame) as (...args: unknown[]) => Promise<unknown>
    frame.evaluate = (async (...args: unknown[]) => {
      const answer = await evaluate(...args)
      if ((args[1] as unknown[] | undefined)?.[1] === 'watchFile') await evaluate(script)
      return answer
    }) as typeof frame.evaluate
  }
  await t.test('and removes it', async () => {
    await openWith(`document.getElementById('file').remove()`)
    const call = acting.fails(409, 'approval_stale', [upload])
    await acting.answer(await acting.question(acting.questions.length), true)
    assert.match((await call).message, /took the file input away before/)
  })
  await t.test('and puts it into another frame', async () => {
    await openWith(`document.getElementById('other').contentDocument.body.append(document.getElementById('file'))`)
    const call = acting.fails(409, 'approval_stale', [upload])
    await acting.answer(await acting.question(acting.questions.length), true)
    assert.match((await call).message, /took the file input away before/)
  })
  assert.deepEqual(copiesOf(acting), [])
  await t.test('at any moment after the answer', async () => {
    for (let ms = 0; ms < 40; ms += 2) {
      const page = await acting.open('/upload')
      await page.evaluate(reads(''))
      const call = acting.agent.call('POST', `/tabs/${acting.tabId}/actions`, { body: { actions: [upload] } })
      const question = await acting.question(acting.questions.length)
      await Promise.all([page.evaluate(`void setTimeout(() => document.getElementById('file').remove(), ${ms})`), acting.answer(question, true)])
      const { status } = await call
      assert.ok(status === 200 || status === 409, String(status))
      if (status === 200) assert.deepEqual(await page.evaluate(`window.seen`), FILE, `after ${ms} ms`)
      await acting.agent.call('DELETE', `/tabs/${acting.tabId}`)
    }
  })
})

test('the site gets the bytes that the user has allowed, whatever happens to the file later', async (t) => {
  const { acting, page, path, upload } = await setup(t)
  const secret = join(acting.dataDir, 'profiles.json')
  const swap = (): void => {
    rmSync(path)
    symlinkSync(secret, path)
  }
  for (const when of ['before the click', 'during the question about the form']) {
    await page.goto(`${acting.site.url}/upload`)
    rmSync(path, { force: true })
    writeFileSync(path, 'hello world')
    const attaching = acting.act([upload])
    await acting.answer(await acting.question(acting.questions.length), true)
    await attaching
    if (when === 'before the click') swap()
    const sending = acting.act([{ type: 'click', selector: '#send' }])
    const question = await acting.question(acting.questions.length)
    if (when !== 'before the click') swap()
    await acting.answer(question, true)
    assert.equal((await sending).results[0]?.submitted, true)
    const { body = '' } = acting.site.posts.at(-1) ?? {}
    assert.match(body, /filename="path-marker\.txt"[^]*?\r\n\r\nhello world\r\n--/, when)
    assert.ok(!body.includes('profiles'), body)
  }
})

/** The folders of the copies that the engine keeps. */
function copiesOf({ dataDir }: Acting): string[] {
  const folder = join(dataDir, 'tmp', 'uploads')
  return existsSync(folder) ? readdirSync(folder) : []
}

test('the private copy goes with its tab and with the engine', async (t) => {
  const { acting, upload } = await setup(t)
  const attach = async (): Promise<void> => {
    const call = acting.act([upload])
    await acting.answer(await acting.question(acting.questions.length), true)
    await call
  }
  await attach()
  await attach()
  const uploads = join(acting.dataDir, 'tmp', 'uploads')
  const [first = '', second = ''] = copiesOf(acting)
  assert.ok(first !== '' && second !== '' && first !== second)
  const modes = [uploads, join(uploads, first), join(uploads, first, 'path-marker.txt')].map((path) => statSync(path).mode & 0o777)
  assert.deepEqual(modes, [0o700, 0o700, 0o600])
  const { tabId } = acting
  await acting.open('/upload')
  await attach()
  assert.equal(copiesOf(acting).length, 3)
  await acting.agent.call('DELETE', `/tabs/${tabId}`)
  await waitFor('the end of two copies', () => copiesOf(acting).length === 1)
  // Something that no tab knows of.
  mkdirSync(join(uploads, 'left'))
  await acting.engine.engine.stop()
  assert.ok(!existsSync(uploads))
})

test('only the scheme is shown of a frame that is not on the web', async (t) => {
  const { acting, page, path } = await setup(t)
  const input = '<input id="file" type="file">'
  const sources: Array<[string, string]> = [
    ['data:', `frame.src = 'data:text/html,${input}' + '<!--' + 'x'.repeat(1500000) + '-->'`],
    ['blob:', `frame.src = URL.createObjectURL(new Blob(['${input}'], { type: 'text/html' }))`],
    ['about:', `frame.srcdoc = '${input}'`],
  ]
  for (const [scheme, source] of sources) {
    await page.evaluate(`{ document.body.innerHTML = '<iframe></iframe>'; const frame = document.querySelector('iframe'); ${source} }`)
    const ref = await waitForInput(acting)
    const call = acting.act([{ type: 'upload', ref, path }])
    const question = await acting.question(acting.questions.length)
    await acting.answer(question, true)
    await call
    assert.deepEqual(question.summary, { path, size: 11, target: `${scheme} (not a web address)`, page: `${acting.site.url}/upload` })
  }
})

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

test('nobody is asked about a file of the data folder while a folder on its path is swapped', async (t) => {
  const { acting, upload } = await setup(t)
  const { size } = statSync(join(acting.dataDir, 'profiles.json'))
  const path = swapping(t, tempDir(t), acting.dataDir, 'profiles.json')
  const tabs = [acting.tabId]
  while (tabs.length < 4) tabs.push((await acting.agent.openTab('work', `${acting.site.url}/upload`)).id)
  const end = performance.now() + 6_000
  let calls = 0
  let answered = 0
  const answering = setInterval(() => {
    for (const question of acting.questions.slice(answered)) void acting.answer(question, false).catch(() => {})
    answered = acting.questions.length
  }, 5)
  await Promise.all(tabs.map(async (id) => {
    for (; performance.now() < end; calls++) await acting.agent.call('POST', `/tabs/${id}/actions`, { body: { actions: [{ ...upload, path }] } })
  }))
  clearInterval(answering)
  t.diagnostic(`${calls} calls, ${acting.questions.length} questions`)
  assert.notEqual(size, 'harmless'.length)
  for (const { summary } of acting.questions) assert.equal(summary.size, 'harmless'.length)
})

test('an upload is a success when the page keeps the news about it to itself', async (t) => {
  const { acting, upload } = await setup(t)
  const page = await acting.open('/upload')
  await page.evaluate(`addEventListener('input', (event) => event.stopImmediatePropagation(), true)`)
  const call = acting.act([upload])
  await acting.answer(await acting.question(), true)
  await call
  // The private copy is still there for the page.
  assert.equal(await page.evaluate(`document.getElementById('file').files[0].text()`), 'hello world')

  // One that takes the file out again has not got it.
  await acting.open('/upload')
  await acting.page.evaluate(`addEventListener('input', (event) => { event.stopImmediatePropagation(); document.getElementById('file').value = '' }, true)`)
  const failure = acting.fails(409, 'approval_stale', [upload])
  await acting.answer(await acting.question(1), true)
  await failure
})
