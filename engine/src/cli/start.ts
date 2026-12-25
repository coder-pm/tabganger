import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import type { StandaloneArgs } from '../args.ts'
import { DEFAULT_PORT } from '../args.ts'
import { cut } from '../cut.ts'
import { setLogLevel } from '../log.ts'
import type { RunnerOverrides } from '../runner.ts'
import { prepareProcess, standaloneConfig } from '../runner.ts'
import { Terminal } from './terminal.ts'
import { visible } from './visible.ts'

const OPTIONS = {
  foreground: { type: 'boolean' },
  'data-dir': { type: 'string' },
  port: { type: 'string' },
  verbose: { type: 'boolean' },
} as const
/** A word of the command line in a message is cut after this many characters. */
const MAX_SHOWN_WORD = 100

export interface StartOverrides extends RunnerOverrides {
  /** False starts without a terminal. */
  terminal?: boolean
}

interface StartArgs {
  foreground: boolean
  verbose: boolean
  engine: StandaloneArgs
}

/** Runs the engine in this process with a person at the terminal. Returns what is wrong with the options, or null. */
export function start(argv: string[], overrides: StartOverrides = {}): string | null {
  prepareProcess()
  const args = parseOptions(argv)
  if (typeof args === 'string') return args
  if (!args.foreground) {
    refuse('The background engine is not built yet. Run `tabganger start --foreground` in a terminal window and leave it open.')
    return null
  }
  const hasTerminal = process.stdin.isTTY && process.stdout.isTTY
  if (!hasTerminal && overrides.terminal !== false) {
    refuse('Start Tabganger in a terminal window. It asks you there before a form or a post is sent.')
    return null
  }
  setLogLevel(args.verbose ? 'info' : 'warn')
  new Terminal(overrides).start(() => {
    const { config, ...rest } = standaloneConfig(args.engine, overrides)
    return { ...rest, config: { ...config, captureDirHint: 'Choose another data folder with --data-dir.' } }
  })
  return null
}

function refuse(message: string): void {
  process.stderr.write(`${message}\n`)
  process.exitCode = 2
}

/** Returns a sentence when the options are wrong. There is none that turns the questions or the sandbox off. */
function parseOptions(argv: string[]): StartArgs | string {
  // The errors of the strict mode are not made for a user, so this looks at each word itself.
  const { tokens } = parseArgs({ args: argv, options: OPTIONS, strict: false, allowPositionals: true, tokens: true })
  const given = new Map<string, string>()
  for (const token of tokens) {
    if (token.kind === 'option-terminator') continue
    if (token.kind === 'positional') return `There is nothing to do with "${shown(token.value)}".`
    const { name, rawName, value = '', inlineValue = false } = token
    if (!isOption(name)) return `There is no option ${shown(rawName)}.`
    if (OPTIONS[name].type === 'boolean' && inlineValue) return `${rawName} takes no value.`
    // What looks like the next option is no folder. The user has left the folder out.
    if (name === 'data-dir' && (value === '' || (!inlineValue && /^-./.test(value)))) return '--data-dir needs a folder.'
    given.set(name, value)
  }
  const [portText = String(DEFAULT_PORT), dataDir] = [given.get('port'), given.get('data-dir')]
  const port = Number(portText)
  if (!/^\d+$/.test(portText) || port < 1 || port > 65535) return 'The port must be a whole number from 1 to 65535.'
  return {
    foreground: given.has('foreground'),
    verbose: given.has('verbose'),
    engine: {
      mode: 'standalone',
      port,
      approve: 'ask',
      sandbox: true,
      ...(dataDir === undefined ? {} : { dataDir: resolve(dataDir) }),
    },
  }
}

function isOption(name: string): name is keyof typeof OPTIONS {
  return Object.hasOwn(OPTIONS, name)
}

function shown(word: string): string {
  return visible(cut(word, MAX_SHOWN_WORD))
}
