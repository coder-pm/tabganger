import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { PageContent } from '../../src/content.ts'
import type { Acting } from '../helpers/acting.ts'
import { startActing } from '../helpers/acting.ts'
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
