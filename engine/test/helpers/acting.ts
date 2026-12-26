import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'
import type { ActionResult } from '../../src/actions.ts'
import type { PageContent } from '../../src/content.ts'
import type { EngineConfig } from '../../src/engine.ts'
import type { Limits } from '../../src/limits.ts'
import type { ApprovalRequest } from '../../src/protocol.ts'
import type { FormAnswer, TabView } from '../../src/tabs.ts'
import type { Site } from '../site/server.ts'
import { startSite } from '../site/server.ts'
import type { Failure } from './api.ts'
import { Agent } from './api.ts'
import { onCleanup, tempDir } from './cleanup.ts'
import type { LiveEngine } from './in-process.ts'
import { startLiveEngine } from './in-process.ts'
import type { Page } from './user.ts'
import { waitFor } from './wait.ts'

export interface ActionsAnswer {
  results: Array<ActionResult<TabView>>
  url: string
  title: string
}

/** An event that a page of the test site has recorded. */
export interface PageEvent {
  type: string
  isTrusted: boolean
  timeStamp: number
  x: number
  y: number
  key?: string
  shiftKey?: boolean
  target: string
}

/** Short pauses, so that a test does not wait for a person. */
const QUICK: Partial<Limits> = { pace: 0.05, submitMs: 50 }

/** An agent with one tab. */
export class Acting {
  readonly engine: LiveEngine
  readonly agent: Agent
  readonly site: Site
  readonly dataDir: string
  readonly profileId: string
  tabId = ''

  constructor(engine: LiveEngine, site: Site, dataDir: string, profileId: string) {
    this.engine = engine
    this.agent = new Agent(engine.state.api.port)
    this.site = site
    this.dataDir = dataDir
    this.profileId = profileId
  }

  /** The newest tab in the browser, for looking at a page without the engine. */
  get page(): Page {
    const page = this.engine.context(this.profileId).pages().at(-1)
    assert.ok(page)
    return page
  }

  async open(path: string): Promise<Page> {
    this.tabId = (await this.agent.openTab(this.profileId, this.site.url + path)).id
    return this.page
  }

  /** Opens a page and closes the one before. For tests with so many pages that they would slow the browser down. */
  async openNext(path: string): Promise<Page> {
    const before = this.tabId
    const page = await this.open(path)
    if (before) assert.equal((await this.agent.call('DELETE', `/tabs/${before}`)).status, 204)
    return page
  }

  async content(): Promise<PageContent> {
    const answer = await this.agent.call('GET', `/tabs/${this.tabId}/content`)
    assert.equal(answer.status, 200, JSON.stringify(answer.body))
    return answer.body as PageContent
  }

  /** The ref of the element with this role and name. */
  async ref(role: string, name: string): Promise<string> {
    const { elements, snapshot } = await this.content()
    const found = elements.find((element) => element.role === role && element.name === name)
    assert.ok(found, `no ${role} "${name}" in ${snapshot}`)
    return found.ref
  }

  /** Waits until the profile has this many tabs and each has loaded. Returns those beside the acted one. */
  async otherTabs(count: number): Promise<TabView[]> {
    return waitFor(`${count} other tabs`, async () => {
      const others = (await this.agent.tabs(this.profileId)).filter(({ id }) => id !== this.tabId)
      return others.length === count && others.every(({ title }) => title !== '') ? others : null
    })
  }

  async act(actions: object[], fields: object = {}): Promise<ActionsAnswer> {
    const answer = await this.agent.call('POST', `/tabs/${this.tabId}/actions`, { body: { actions, ...fields } })
    assert.equal(answer.status, 200, JSON.stringify(answer.body))
    return answer.body as ActionsAnswer
  }

  fails(status: number, code: string, actions: object[], fields: object = {}): Promise<Failure> {
    return this.agent.fails(status, code, 'POST', `/tabs/${this.tabId}/actions`, { body: { actions, ...fields } })
  }

  async form(body: object): Promise<FormAnswer> {
    const answer = await this.agent.call('POST', `/tabs/${this.tabId}/form`, { body })
    assert.equal(answer.status, 200, JSON.stringify(answer.body))
    return answer.body as FormAnswer
  }

  formFails(status: number, code: string, body: object): Promise<Failure> {
    return this.agent.fails(status, code, 'POST', `/tabs/${this.tabId}/form`, { body })
  }

  get questions(): ApprovalRequest[] {
    return this.engine.messages.filter((message) => message.type === 'approval.request')
  }

  /** Waits for the question that comes after this many others. */
  question(before = 0): Promise<ApprovalRequest> {
    return waitFor('a question', () => this.questions[before])
  }

  async answer({ requestId }: ApprovalRequest, allow: boolean): Promise<void> {
    await this.engine.ok({ type: 'approval.resolve', requestId, allow })
  }
}

export async function startActing(t: TestContext, limits: Partial<Limits> = {}, config: Partial<EngineConfig> = {}, browsersDir?: string): Promise<Acting> {
  const site = await startSite()
  onCleanup(t, () => site.close())
  const dataDir = tempDir(t)
  const engine = await startLiveEngine(t, dataDir, { ...config, limits: { ...QUICK, ...limits } }, browsersDir)
  return new Acting(engine, site, dataDir, await engine.create('work'))
}

/**
 * Lets the page open a tab and show a dialog at the first key in the field with this id. A long text at the
 * pace of a person is still being typed when the test has seen the tab.
 */
export async function opensAtKey(page: Page, id: string): Promise<void> {
  await page.evaluate(`document.getElementById('${id}').addEventListener('keydown', () => { window.opened = open('/slow?ms=0'); alert('Careful') }, { once: true })`)
}

export async function eventsOf(page: Page, type: string): Promise<PageEvent[]> {
  const events = await page.evaluate<PageEvent[]>(`JSON.parse(document.getElementById('events').textContent)`)
  return events.filter((event) => event.type === type)
}
