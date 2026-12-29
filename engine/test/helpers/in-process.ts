import assert from 'node:assert/strict'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import type { BrowserDriver, LaunchOptions } from '../../src/browser/driver.ts'
import type { PatchrightSession } from '../../src/browser/patchright.ts'
import { PatchrightDriver } from '../../src/browser/patchright.ts'
import type { Engine, EngineConfig } from '../../src/engine.ts'
import { createEngine } from '../../src/engine.ts'
import type { Command, EngineMessage, ProfileView, ReplyMessage, StateMessage } from '../../src/protocol.ts'
import { onCleanup, tempDir } from './cleanup.ts'
import { BROWSERS_DIR, SANDBOX, TOKEN } from './environment.ts'
import { assertEngineMessage } from './message-shapes.ts'

type WithoutId<T> = T extends unknown ? Omit<T, 'id'> : never

/** An engine inside the test process. */
export class TestEngine {
  readonly engine: Engine
  readonly messages: EngineMessage[] = []
  #nextId = 1

  constructor(t: TestContext, driver: BrowserDriver, dataDir: string, config: Partial<EngineConfig> = {}) {
    this.engine = createEngine({
      config: {
        managed: false,
        dataDir,
        token: TOKEN,
        // Any free port. The state has the real one.
        port: 0,
        captureDir: join(tempDir(t), 'captures'),
        downloadsDir: join(dataDir, 'downloads'),
        defaultProfile: null,
        sandbox: SANDBOX,
        approve: 'ask',
        ...config,
      },
      driver,
      send: (message) => {
        assertEngineMessage(message)
        this.messages.push(structuredClone(message))
      },
    })
    onCleanup(t, async () => {
      await this.engine.stop()
    })
  }

  async start(): Promise<this> {
    await this.engine.start()
    this.engine.sendState()
    return this
  }

  get states(): StateMessage[] {
    return this.messages.filter((message) => message.type === 'state')
  }

  get state(): StateMessage {
    const state = this.states.at(-1)
    assert.ok(state)
    return state
  }

  profile(id: string): ProfileView | undefined {
    return this.state.profiles.find((profile) => profile.id === id)
  }

  /** Sends a command and returns its one reply. */
  async command(command: WithoutId<Command>): Promise<ReplyMessage> {
    const id = String(this.#nextId++)
    await this.engine.handle({ ...command, id })
    const replies = this.messages.filter((message) => message.type === 'reply' && message.id === id)
    assert.equal(replies.length, 1)
    return replies[0] as ReplyMessage
  }

  async ok(command: WithoutId<Command>): Promise<Record<string, unknown>> {
    const reply = await this.command(command)
    assert.ok(reply.ok, JSON.stringify(reply))
    return reply.result
  }

  async fails(command: WithoutId<Command>, code: string): Promise<string> {
    const reply = await this.command(command)
    assert.ok(!reply.ok, 'the command should have failed')
    assert.equal(reply.error.code, code)
    return reply.error.message
  }

  async create(name: string): Promise<string> {
    const { profile } = await this.ok({ type: 'profiles.create', name })
    return (profile as ProfileView).id
  }
}

/** The real driver, with its sessions within reach so that a test can play the user. */
export class WatchedDriver extends PatchrightDriver {
  readonly sessions = new Map<string, PatchrightSession>()
  launches = 0

  override async launch(options: LaunchOptions): Promise<PatchrightSession> {
    this.launches++
    const session = await super.launch(options)
    this.sessions.set(options.userDataDir, session)
    return session
  }
}

export interface LiveEngine extends TestEngine {
  driver: WatchedDriver
  context(profileId: string): PatchrightSession['context']
}

/** An engine in the test process that drives a real browser. */
export async function startLiveEngine(
  t: TestContext,
  dataDir: string,
  config: Partial<EngineConfig> = {},
  browsersDir = BROWSERS_DIR,
  driverOptions: Partial<ConstructorParameters<typeof PatchrightDriver>[0]> = {},
): Promise<LiveEngine> {
  const driver = new WatchedDriver({ browsersDir, tmpDir: join(dataDir, 'tmp'), ...driverOptions })
  const engine = await new TestEngine(t, driver, dataDir, config).start()
  assert.equal(engine.state.browser.status, 'ready', 'no browser found, run "npm run browser:install" first')
  const context = (profileId: string): PatchrightSession['context'] => {
    const session = driver.sessions.get(join(dataDir, 'profiles', profileId))
    assert.ok(session)
    return session.context
  }
  return Object.assign(engine, { driver, context })
}
