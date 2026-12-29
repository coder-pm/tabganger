import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { PageContent } from '../../src/content.ts'
import type { Acting } from '../helpers/acting.ts'
import { startActing } from '../helpers/acting.ts'
import { longestTurn } from '../helpers/gap.ts'
import { waitFor } from '../helpers/wait.ts'
import { given } from '../site/server.ts'

async function read({ agent, tabId }: Acting, query: string): Promise<PageContent> {
  const answer = await agent.call('GET', `/tabs/${tabId}/content${query}`)
  assert.equal(answer.status, 200, JSON.stringify(answer.body))
  return answer.body as PageContent
}

/** The addresses in the elements, which must be those in the snapshot too. */
function addressesIn({ elements, snapshot }: PageContent): Array<string | undefined> {
  const addresses = elements.filter(({ role }) => role === 'link').map(({ url }) => url)
  // An address with a sign such as "#" at its start is in quotes there.
  assert.deepEqual([...snapshot.matchAll(/- \/url: "?(.*?)"?$/gm)].map(([, url]) => url), addresses)
  return addresses
}

const LINKS = '<a href="/a?b=1">One</a><a href="#part">Two</a><a href="c">Three</a><a href="https://example.com/d">Four</a><a href="http://[">Five</a>'

test('the links of a page and of a frame are full addresses on request', async (t) => {
  const acting = await startActing(t)
  const { url } = acting.site
  const page = await acting.open('/form')
  await page.evaluate(`document.body.innerHTML = ${JSON.stringify(`${LINKS}<iframe></iframe>`)}`)
  // A frame of another site.
  const other = url.replace('127.0.0.1', 'localhost')
  await page.evaluate(`document.querySelector('iframe').src = ${JSON.stringify(other + given('<a href="/in">In</a><a href="next">Next</a>'))}`)
  await waitFor('the frame', async () => (await acting.content()).snapshot.includes('Next'))

  const relative = await read(acting, '?links=relative')
  assert.deepEqual(relative, await acting.content())
  assert.deepEqual(addressesIn(relative), ['/a?b=1', '#part', '/c', 'https://example.com/d', 'http://[', '/in', '/next'])
  const full = await read(acting, '?links=full')
  assert.deepEqual(addressesIn(full), [`${url}/a?b=1`, `${url}/form#part`, `${url}/c`, 'https://example.com/d', 'http://[', `${other}/in`, `${other}/next`])
  // Nothing else is another one.
  assert.deepEqual({ ...full, snapshot: '', elements: [] }, { ...relative, snapshot: '', elements: [] })
})

test('a full address goes by the base element of the page', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open('/')
  await page.evaluate(`document.head.innerHTML = '<base href="https://example.com/docs/">'; document.body.innerHTML = '<a href="a">One</a><a href="/b">Two</a>'`)
  assert.deepEqual(addressesIn(await read(acting, '?links=full')), ['https://example.com/docs/a', 'https://example.com/b'])
})

/** In the page: a base of this length and this many links. */
const withBase = (length: number, links: number): string => `document.head.innerHTML = '<base href="https://example.com/' + 'x'.repeat(${length}) + '/">'
  document.body.innerHTML = '<a href="a">1</a> '.repeat(${links})`

test('a very long base is not put into every link and does not hold up the engine', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open('/')
  await page.evaluate(withBase(200_000, 1_500))
  let content: PageContent | null = null
  const turn = await longestTurn(async () => {
    content = await read(acting, '?links=full')
  })
  assert.ok(content)
  assert.deepEqual(new Set(addressesIn(content)), new Set(['a']))
  const size = JSON.stringify(content).length
  assert.ok(size < 1_000_000, `${size} characters`)
  t.diagnostic(`longest turn ${Math.round(turn)} ms`)
  assert.ok(turn < 200, `${turn} ms`)
})

test('full addresses add at most a million characters and a note says when there are more', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open('/')
  await page.evaluate(`document.body.innerHTML = '<iframe></iframe>'.repeat(10)`)
  const frames = page.frames().slice(1)
  assert.equal(frames.length, 10)
  // With many more links a frame can need longer for its answer than the engine waits for one. Then it is left out.
  for (const frame of frames) await frame.evaluate(withBase(1_500, 100))
  const relative = await read(acting, '?links=relative')
  const full = await read(acting, '?links=full')
  assert.match(full.snapshot, /^- note: The full addresses of the links have more than 1,000,000 characters\./)
  assert.doesNotMatch(relative.snapshot, /- note/)
  const note = full.snapshot.split('\n', 1)[0]?.length ?? 0
  const added = JSON.stringify(full).length - JSON.stringify(relative).length - note
  assert.ok(added > 900_000 && added <= 1_000_010, `${added} characters`)
  const addresses = addressesIn(full)
  assert.equal(addresses.length, 1_000)
  // The first ones are full and all others are not.
  const first = addresses.indexOf('a')
  assert.ok(first > 0)
  assert.ok(addresses.every((address, n) => (n < first ? address?.startsWith('https://example.com/x') : address === 'a')))
})

for (const [what, paragraphs, ms] of [['a small page', 0, 160], ['a large page', 3_000, 60]] as const) {
  test(`no link gets an address that ${what} never had while the page changes its own`, async (t) => {
    const acting = await startActing(t)
    const page = await acting.open('/')
    const address = `${acting.site.url}/forum/thread-1`
    await page.evaluate(`history.replaceState(null, '', '/forum/')
      document.body.innerHTML = '<a href="${address}">Thread</a>' + '<p>Text</p>'.repeat(${paragraphs})
      let n = 0
      setInterval(() => history.replaceState(null, '', n++ % 2 ? '/forum/' : '/other/deep/'), ${ms})`)
    const seen: Record<string, number> = {}
    for (let n = 0; n < 100; n++) {
      const [url = ''] = addressesIn(await read(acting, '?links=full'))
      seen[url] = (seen[url] ?? 0) + 1
    }
    t.diagnostic(JSON.stringify(seen))
    // Without a full address the link is as the page has it.
    assert.deepEqual(Object.keys(seen).filter((url) => ![address, 'thread-1', '/forum/thread-1'].includes(url)), [])
    if (paragraphs === 0) assert.ok((seen[address] ?? 0) > 50)
  })
}

test('the links stay as the page has them when its base never stands still', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open('/')
  await page.evaluate(`document.head.innerHTML = '<base href="/">'
    document.body.innerHTML = '<a href="/forum/thread-1">Thread</a>' + '<p>Text</p>'.repeat(3000)
    let n = 0
    setInterval(() => { document.querySelector('base').href = '/' + n++ + '/' }, 5)`)
  assert.deepEqual(addressesIn(await read(acting, '?links=full')), ['/forum/thread-1'])
})

test('an address that the page has only during the snapshot gives no wrong link', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open('/')
  const address = `${acting.site.url}/forum/thread-1`
  const goTo = (path: string): Promise<unknown> => page.evaluate(`history.replaceState(null, '', '${path}')`)
  await goTo('/other/deep/')
  await page.evaluate(`document.body.innerHTML = '<a href="${address}">Thread</a>'`)
  const snapshot = page.ariaSnapshotJSON.bind(page)
  let count = 0
  t.mock.method(page, 'ariaSnapshotJSON', async (...args: Parameters<typeof snapshot>) => {
    count++
    await goTo('/forum/')
    const nodes: unknown = await snapshot(...args)
    await goTo('/other/deep/')
    return nodes
  })
  assert.deepEqual([addressesIn(await read(acting, '?links=full')), count], [['thread-1'], 3])
})

test('a secret is in no full address, also when it is in the base', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open('/')
  await page.evaluate(`document.head.innerHTML = '<base href="https://example.com/Zq9%20mark%2Fer/">'
    document.body.innerHTML = '<input type="password" value="Zq9 mark/er"><a href="a">One</a><a href="/y?q=Zq9+mark%2Fer#end">Two</a>'`)
  const content = await read(acting, '?links=full')
  assert.deepEqual(addressesIn(content), ['https://example.com//a', 'https://example.com/y?q=#end'])
  assert.ok(!JSON.stringify(content).includes('mark'), content.snapshot)
})

test('a link and a heading with a long name have it in the snapshot once and without a secret', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open('/')
  const words = (mark: string): string => `${mark}-begin ${'y'.repeat(901 - 2 * mark.length - 12)} ${mark}-end`
  assert.equal(words('one').length, 901)
  await page.evaluate(`document.body.innerHTML = ${JSON.stringify(
    `<input type="password" value="pw-marker"><a href="/x">${words('one')}</a><h2>${words('two')}</h2><a href="/z"><div>${words('three')}</div><p>rest</p></a><h3>${words('four')} pw-marker</h3>`,
  )}`)
  const { snapshot } = await acting.content()
  for (const mark of ['one', 'two', 'three', 'four']) assert.equal(snapshot.split(words(mark)).length, 2, `${mark}: ${snapshot}`)
  assert.ok(!snapshot.includes('pw-marker'), snapshot)
})
