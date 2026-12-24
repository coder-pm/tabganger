import assert from 'node:assert/strict'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import type { EngineMessage, ProfileView, ReplyMessage, StateMessage } from '../../src/protocol.ts'
import type { RunOverrides } from '../../src/run.ts'
import { onCleanup } from './cleanup.ts'
import { TOKEN } from './environment.ts'
import { assertEngineMessage } from './message-shapes.ts'
import { pickPort } from './ports.ts'
import { waitFor } from './wait.ts'

const MAIN = join(import.meta.dirname, '../../src/main.ts')
/** Runs fake-engine.ts in place of the engine's entry point. */
export const FAKE_ENGINE = join(import.meta.dirname, 'fake-engine.ts')
const WITH_OVERRIDES = join(import.meta.dirname, 'engine-with-overrides.ts')

/** The arguments for node. Without overrides this is the entry point the app starts. */
export function engineCommand(args: string[], overrides?: RunOverrides): string[] {
  return overrides ? [WITH_OVERRIDES, JSON.stringify(overrides), ...args] : [MAIN, ...args]
}

interface StartOptions {
  args?: string[]
  overrides?: RunOverrides
  /** A script to run in place of the engine's entry point. */
  script?: string
  env?: Record<string, string>
}

/** A real engine process with the app's side of the pipes. */
export class EngineProcess {
  readonly child: ChildProcessWithoutNullStreams
  readonly messages: EngineMessage[] = []
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>
  stdout = ''
  stderr = ''
  #parsed = 0
  #closed = false

  constructor(t: TestContext, options: StartOptions = {}) {
    const { overrides, script, env = {} } = options
    const args = [...(options.args ?? [])]
    // The default port may belong to a real engine on this computer.
    if (args.includes('--standalone') && !args.includes('--port')) args.push('--port', String(pickPort()))
    const command = script ? [script, ...args] : engineCommand(args, overrides)
    this.child = spawn(process.execPath, command, { env: { ...process.env, ...env } })
    this.child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      this.stdout += chunk
      const lines = this.stdout.split('\n')
      for (const line of lines.slice(this.#parsed, -1)) this.messages.push(JSON.parse(line) as EngineMessage)
      this.#parsed = lines.length - 1
    })
    this.child.stderr.setEncoding('utf8').on('data', (chunk: string) => (this.stderr += chunk))
    // Writing to an engine that has just gone is part of some tests.
    this.child.stdin.on('error', () => {})
    this.exited = new Promise((resolve) => {
      this.child.once('close', (code, signal) => {
        this.#closed = true
        resolve({ code, signal })
      })
    })
    onCleanup(t, async () => {
      if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill('SIGKILL')
      await this.exited
      this.messages.forEach(assertEngineMessage)
    })
  }

  get pid(): number {
    assert.ok(this.child.pid)
    return this.child.pid
  }

  write(line: string): void {
    this.child.stdin.write(line)
  }

  send(message: Record<string, unknown>): void {
    this.write(`${JSON.stringify(message)}\n`)
  }

  async reply(id: string): Promise<ReplyMessage> {
    return waitFor(`the reply to ${id}, stderr: ${this.stderr}`, () => {
      const reply = this.messages.find((message) => message.type === 'reply' && message.id === id)
      if (!reply) this.#failOnExit()
      return reply as ReplyMessage | undefined
    })
  }

  async command(message: Record<string, unknown> & { id: string }): Promise<ReplyMessage> {
    this.send(message)
    return this.reply(message.id)
  }

  async state(check: (state: StateMessage) => boolean = () => true): Promise<StateMessage> {
    return waitFor('a state', () => {
      const state = this.messages.filter((message) => message.type === 'state').find(check)
      if (!state) this.#failOnExit()
      return state
    })
  }

  /** Creates a profile and returns its id. */
  async create(name: string): Promise<string> {
    const reply = await this.command({ type: 'profiles.create', id: `create ${name}`, name })
    assert.ok(reply.ok, JSON.stringify(reply))
    return (reply.result.profile as ProfileView).id
  }

  async configure(dataDir: string, fields: Record<string, unknown> = {}): Promise<void> {
    const reply = await this.command(configureMessage(dataDir, fields))
    assert.ok(reply.ok, JSON.stringify(reply))
  }

  get fatal(): { code: string; message: string } | undefined {
    return this.messages.find((message) => message.type === 'fatal')
  }

  #failOnExit(): void {
    if (this.#closed) {
      throw new Error(`the engine ended with ${this.child.exitCode ?? this.child.signalCode}: ${this.stderr}`)
    }
  }
}

export function configureMessage(dataDir: string, fields: Record<string, unknown> = {}): Record<string, unknown> & { id: string } {
  return {
    type: 'configure',
    id: 'configure',
    protocol: 1,
    token: TOKEN,
    port: pickPort(),
    dataDir,
    downloadsDir: join(dataDir, 'downloads'),
    ...fields,
  }
}
