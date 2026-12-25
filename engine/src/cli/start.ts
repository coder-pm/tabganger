import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import type { StandaloneArgs } from '../args.ts'
import { DEFAULT_PORT } from '../args.ts'
import { setLogLevel } from '../log.ts'
import type { RunnerOverrides } from '../runner.ts'
import { prepareProcess, standaloneConfig } from '../runner.ts'
import { Terminal } from './terminal.ts'

export interface StartOverrides extends RunnerOverrides {
  /** False starts without a terminal. */
  terminal?: boolean
}

interface StartArgs {
  foreground: boolean
  verbose: boolean
  engine: StandaloneArgs
}

/** Runs the engine in this process with a person at the terminal. Returns false when the options are wrong. */
export function start(argv: string[], overrides: StartOverrides = {}): boolean {
  prepareProcess()
  const args = parseOptions(argv)
  if (!args) return false
  if (!args.foreground) {
    refuse('The background engine is not built yet. Run `tabganger start --foreground` in a terminal window and leave it open.')
    return true
  }
  const hasTerminal = process.stdin.isTTY && process.stdout.isTTY
  if (!hasTerminal && overrides.terminal !== false) {
    refuse('Start Tabganger in a terminal window. It asks you there before a form or a post is sent.')
    return true
  }
  setLogLevel(args.verbose ? 'info' : 'warn')
  new Terminal(overrides).start(() => standaloneConfig(args.engine, overrides))
  return true
}

function refuse(message: string): void {
  process.stderr.write(`${message}\n`)
  process.exitCode = 2
}

/** Returns null when the options are wrong. There is none that turns the questions or the sandbox off. */
function parseOptions(argv: string[]): StartArgs | null {
  let values
  try {
    values = parseArgs({
      args: argv,
      options: {
        foreground: { type: 'boolean' },
        'data-dir': { type: 'string' },
        port: { type: 'string', default: String(DEFAULT_PORT) },
        verbose: { type: 'boolean' },
      },
    }).values
  } catch {
    return null
  }
  const port = Number(values.port)
  if (!/^\d+$/.test(values.port) || port < 1 || port > 65535 || values['data-dir'] === '') return null
  return {
    foreground: values.foreground ?? false,
    verbose: values.verbose ?? false,
    engine: {
      mode: 'standalone',
      port,
      approve: 'ask',
      sandbox: true,
      ...(values['data-dir'] === undefined ? {} : { dataDir: resolve(values['data-dir']) }),
    },
  }
}
