import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { spawn } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import type { StartOverrides } from '../../src/cli/start.ts'
import { Agent } from './api.ts'
import { onCleanup, tempDir } from './cleanup.ts'
import { BROWSERS_DIR, SANDBOX, TOKEN } from './environment.ts'
import { pickPort } from './ports.ts'
import { waitFor } from './wait.ts'

const SCRIPT = join(import.meta.dirname, 'terminal-with-overrides.ts')

interface Options {
  args?: string[]
  overrides?: StartOverrides
  env?: Record<string, string>
  dataDir?: string
  port?: number
  /** A file that is loaded before the engine. */
  first?: string
}

/** A real engine process with a person at its terminal. Its text goes through pipes. */
export class TerminalProcess {
  readonly child: ChildProcessWithoutNullStreams
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>
  readonly dataDir: string
  readonly agent: Agent
  stdout = ''
  stderr = ''
  #closed = false

  constructor(t: TestContext, { args = [], overrides = {}, env = {}, dataDir = join(tempDir(t), 'data'), port = pickPort(), first }: Options = {}) {
    this.dataDir = dataDir
    this.agent = new Agent(port)
    const all: StartOverrides = { terminal: false, sandbox: SANDBOX, browsersDir: BROWSERS_DIR, ...overrides }
    const command = [SCRIPT, JSON.stringify(all), '--foreground', '--data-dir', dataDir, '--port', String(port), ...args]
    this.child = spawn(process.execPath, first === undefined ? command : ['--import', first, ...command], { env: { ...process.env, ...env } })
    this.child.stdout.setEncoding('utf8').on('data', (chunk: string) => (this.stdout += chunk))
    this.child.stderr.setEncoding('utf8').on('data', (chunk: string) => (this.stderr += chunk))
    this.child.stdin.on('error', () => {})
    this.exited = new Promise((resolve) => {
      this.child.once('close', (code, signal) => {
        this.#closed = true
        resolve({ code, signal })
      })
    })
    onCleanup(t, async () => {
      if (!this.#closed) this.child.kill('SIGKILL')
      await this.exited
    })
  }

  type(...lines: string[]): void {
    this.child.stdin.write(lines.map((line) => `${line}\n`).join(''))
  }

  /** Waits for a text on the screen, which counts from `after` on. Returns what is there then. */
  async shows(text: string | RegExp, after = 0): Promise<string> {
    const wait = waitFor(String(text), () => {
      const shown = this.stdout.slice(after)
      if (typeof text === 'string' ? shown.includes(text) : text.test(shown)) return shown
      if (this.#closed) throw new Error(`the engine ended without ${String(text)}`)
      return undefined
    })
    return wait.catch((error: unknown) => {
      throw new Error(`${String(error)}\nstdout: ${this.stdout.slice(after)}\nstderr: ${this.stderr}`)
    })
  }

  /** Types the lines and waits for the text after them. */
  async answers(lines: string | string[], text: string | RegExp): Promise<string> {
    const before = this.stdout.length
    this.type(...[lines].flat())
    return this.shows(text, before)
  }

  async ready(): Promise<this> {
    await this.shows('Leave this window open.')
    return this
  }
}

/** A terminal that is ready, with a token that the test knows. */
export async function startTerminal(t: TestContext, options: Options = {}): Promise<TerminalProcess> {
  const dataDir = options.dataDir ?? tempDir(t)
  const tokenFile = join(dataDir, 'api-token')
  if (!existsSync(tokenFile)) writeFileSync(tokenFile, `${TOKEN}\n`, { mode: 0o600 })
  return new TerminalProcess(t, { ...options, dataDir }).ready()
}
