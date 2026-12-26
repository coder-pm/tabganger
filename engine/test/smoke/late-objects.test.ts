import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import type { PageContent } from '../../src/content.ts'
import type { Answer } from '../helpers/api.ts'
import { Agent } from '../helpers/api.ts'
import { onCleanup, tempDir } from '../helpers/cleanup.ts'
import { EngineProcess } from '../helpers/engine-process.ts'
import { BROWSERS_DIR, SANDBOX } from '../helpers/environment.ts'
import { given, startSite } from '../site/server.ts'

const FORM = given('<h1>Form</h1><form><input aria-label="Text"><select aria-label="Choice"><option>a<option>b</select><button>Go</button></form>')

/** A real engine process with a profile without a window. */
class Running {
  readonly engine: EngineProcess
  readonly agent: Agent
  readonly profileId: string
  readonly #url: string

  constructor(engine: EngineProcess, port: number, profileId: string, url: string) {
    this.engine = engine
    this.agent = new Agent(port)
    this.profileId = profileId
    this.#url = url
  }

  /** Opens a tab with the form. Returns its id and what starts a form call on it. */
  async openForm(): Promise<{ id: string; fill: () => Promise<Answer> }> {
    const { id } = await this.agent.openTab(this.profileId, this.#url + FORM)
    const { elements } = (await this.agent.call('GET', `/tabs/${id}/content`)).body as PageContent
    const ref = (role: string): string | undefined => elements.find((element) => element.role === role)?.ref
    const fields = [{ ref: ref('combobox'), value: 'b' }, { ref: ref('textbox'), value: 'abcdef' }]
    return { id, fill: () => this.agent.call('POST', `/tabs/${id}/form`, { body: { fields } }) }
  }

  /** Repeats a round. An engine that has ended says in which one. */
  async repeat(rounds: number, round: (n: number) => Promise<void>): Promise<void> {
    for (let n = 0; n < rounds; n++) {
      try {
        await round(n)
      } catch (error) {
        const isAlive = (await Promise.race([this.engine.exited, sleep(2_000)])) === undefined
        if (isAlive) throw error
        assert.fail(`the engine ended in round ${n}: ${this.engine.stderr.slice(-1_500)}`)
      }
    }
    // What is left of the last call has time to fail.
    assert.equal(await Promise.race([this.engine.exited, sleep(2_000, 'alive')]), 'alive', this.engine.stderr.slice(-1_500))
    const { id } = await this.openForm()
    assert.equal((await this.agent.call('GET', `/tabs/${id}/content`)).status, 200)
  }
}

async function start(t: TestContext): Promise<Running> {
  const site = await startSite()
  onCleanup(t, () => site.close())
  const engine = new EngineProcess(t, { overrides: { sandbox: SANDBOX, browsersDir: BROWSERS_DIR } })
  await engine.configure(tempDir(t))
  const { api } = await engine.state((state) => state.api.listening)
  const profileId = await engine.create('work')
  assert.ok((await engine.command({ type: 'profiles.update', id: 'headless', profileId, headless: true })).ok)
  return new Running(engine, api.port, profileId, site.url)
}

const assertEnded = ({ status, body }: Answer): void => assert.ok(status === 200 || status === 404, `${status} ${JSON.stringify(body)}`)

test('the engine goes on after 150 tabs were closed during a form call', async (t) => {
  const running = await start(t)
  // The profile stays open when the other tab is gone.
  await running.openForm()
  await running.repeat(150, async (n) => {
    const { id, fill } = await running.openForm()
    const close = async (): Promise<Answer> => {
      await sleep(n % 40)
      return running.agent.call('DELETE', `/tabs/${id}`)
    }
    const [answer, closed] = await Promise.all([fill(), close()])
    assertEnded(answer)
    assert.equal(closed.status, 204)
  })
})

test('the engine goes on after 40 profiles were closed during a form call on each of their tabs', async (t) => {
  const running = await start(t)
  await running.repeat(40, async (n) => {
    const tabs = [await running.openForm(), await running.openForm(), await running.openForm()]
    const close = async (): Promise<void> => {
      await sleep(n)
      const { ok } = await running.engine.command({ type: 'profile.close', id: `close ${n}`, profileId: running.profileId })
      assert.ok(ok)
    }
    const [answers] = await Promise.all([Promise.all(tabs.map(({ fill }) => fill())), close()])
    answers.forEach(assertEnded)
  })
})
