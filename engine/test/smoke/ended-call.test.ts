import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import type { StateMessage } from '../../src/protocol.ts'
import type { Answer } from '../helpers/api.ts'
import { Agent, assertError } from '../helpers/api.ts'
import { onCleanup, tempDir } from '../helpers/cleanup.ts'
import { EngineProcess } from '../helpers/engine-process.ts'
import { BROWSERS_DIR, SANDBOX } from '../helpers/environment.ts'
import { waitFor } from '../helpers/wait.ts'
import type { Site } from '../site/server.ts'
import { given, startSite } from '../site/server.ts'

/** The site takes 20 seconds to answer this form. */
const SLOW = given('<form action="/slow"><input name="ms" value="20000"><button id="send">Send</button></form>')
/** The page is busy for this time before the form goes out. */
const busy = (ms: number): string =>
  given(
    `<form method="post" action="/posted"><button id="send">Send</button></form><script>document.forms[0].onsubmit = () => { for (const end = Date.now() + ${ms}; Date.now() < end;); }</script>`,
  )

interface Sending {
  engine: EngineProcess
  agent: Agent
  site: Site
  profileId: string
  tabId: string
  call: Promise<Answer>
  client: AbortController
}

/** The engine process with the limits that it ships with, in a call whose form the user has just allowed. */
async function send(t: TestContext, path: string, timeoutMs = 60_000): Promise<Sending> {
  const site = await startSite()
  onCleanup(t, () => site.close())
  const engine = new EngineProcess(t, { overrides: { sandbox: SANDBOX, browsersDir: BROWSERS_DIR } })
  await engine.configure(tempDir(t))
  const { api } = await engine.state((state) => state.api.listening)
  const agent = new Agent(api.port)
  const profileId = await engine.create('work')
  const { id: tabId } = await agent.openTab(profileId, site.url + path)
  const client = new AbortController()
  const call = agent.call('POST', `/tabs/${tabId}/actions`, { body: { actions: [{ type: 'click', selector: '#send' }], timeoutMs }, signal: client.signal })
  call.catch(() => {})
  const { requestId } = await waitFor('the question', () => engine.messages.find((message) => message.type === 'approval.request'))
  assert.ok((await engine.command({ type: 'approval.resolve', id: 'allow', requestId, allow: true })).ok)
  return { engine, agent, site, profileId, tabId, call, client }
}

/** What is left of the call has time to fail before the engine is asked. */
async function assertLives({ engine, agent, site, profileId }: Sending): Promise<void> {
  assert.equal(await Promise.race([engine.exited, sleep(4_000, 'alive')]), 'alive', engine.stderr)
  const { id } = await agent.openTab(profileId, `${site.url}/`)
  assert.equal((await agent.call('GET', `/tabs/${id}/content`)).status, 200)
}

const isSent = ({ site }: Sending): Promise<unknown> => waitFor('the form', () => site.asked.includes('/slow'))

function assertSubmitted(answer: Answer, status: number, code: string): void {
  assertError(answer, status, code)
  assert.equal((answer.body as { error: { submitted?: true } }).error.submitted, true)
}

test('the engine outlives a client that goes away while a site still answers a form', async (t) => {
  const sending = await send(t, SLOW)
  await isSent(sending)
  await sleep(500)
  sending.client.abort()
  await assert.rejects(sending.call, { name: 'AbortError' })
  await assertLives(sending)
})

test('the engine outlives a profile that is closed while a site still answers a form', async (t) => {
  const sending = await send(t, SLOW)
  await isSent(sending)
  await sleep(500)
  assert.ok((await sending.engine.command({ type: 'profile.close', id: 'close', profileId: sending.profileId })).ok)
  assertSubmitted(await sending.call, 404, 'tab_not_found')
  await assertLives(sending)
})

test('the engine outlives a browser that is killed while a site still answers a form', async (t) => {
  const sending = await send(t, SLOW)
  await isSent(sending)
  await sleep(500)
  const { profiles } = sending.engine.messages.filter((message): message is StateMessage => message.type === 'state').at(-1) ?? {}
  assert.ok(profiles?.[0]?.pid)
  process.kill(profiles[0].pid, 'SIGKILL')
  assertSubmitted(await sending.call, 502, 'browser_ended')
  await assertLives(sending)
})

test('the engine outlives a call that runs out of time while the page is busy with its form', async (t) => {
  const sending = await send(t, busy(20_000), 10_000)
  assertSubmitted(await sending.call, 504, 'timeout')
  await assertLives(sending)
})

test('the engine outlives a tab that is closed while the page is busy with its form', async (t) => {
  const sending = await send(t, busy(6_000))
  await sleep(3_000)
  assert.equal((await sending.agent.call('DELETE', `/tabs/${sending.tabId}`)).status, 204)
  assertSubmitted(await sending.call, 404, 'tab_not_found')
  await assertLives(sending)
})
