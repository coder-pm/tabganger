import { resolve } from 'node:path'
import { parseArgs } from 'node:util'

export const DEFAULT_PORT = 7717

export const USAGE = `Usage:
  node src/main.ts                          started by the app, settings arrive on stdin
  node src/main.ts --standalone [options]   development and tests

Options for --standalone:
  --data-dir <folder>       profiles, browser and lock
  --port <number>           API port, ${DEFAULT_PORT} if not given
  --token-file <file>       API token, created with a fresh token if missing
  --browsers-dir <folder>   browser downloads
  --capture-dir <folder>    captures
  --downloads-dir <folder>  downloads from tabs the user opened
  --approve <mode>          ask, allow or deny
  --no-browser-sandbox      for containers in which the browser sandbox can't start
`

export type ApproveMode = 'ask' | 'allow' | 'deny'

export interface StandaloneArgs {
  mode: 'standalone'
  port: number
  approve: ApproveMode
  sandbox: boolean
  dataDir?: string
  tokenFile?: string
  browsersDir?: string
  captureDir?: string
  downloadsDir?: string
}

/** Returns null when the arguments are wrong. */
export function parseArguments(argv: string[]): { mode: 'managed' } | StandaloneArgs | null {
  // The app never passes a flag. Refusing all of them keeps the sandbox and the approvals on.
  if (argv.length === 0) return { mode: 'managed' }
  let values
  try {
    values = parseArgs({
      args: argv,
      options: {
        standalone: { type: 'boolean' },
        'data-dir': { type: 'string' },
        port: { type: 'string', default: String(DEFAULT_PORT) },
        'token-file': { type: 'string' },
        'browsers-dir': { type: 'string' },
        'capture-dir': { type: 'string' },
        'downloads-dir': { type: 'string' },
        approve: { type: 'string', default: 'ask' },
        'no-browser-sandbox': { type: 'boolean' },
      },
    }).values
  } catch {
    return null
  }
  const { approve } = values
  const port = Number(values.port)
  if (!values.standalone) return null
  if (approve !== 'ask' && approve !== 'allow' && approve !== 'deny') return null
  if (!/^\d+$/.test(values.port) || port < 1 || port > 65535) return null

  const args: StandaloneArgs = {
    mode: 'standalone',
    port,
    approve,
    sandbox: !values['no-browser-sandbox'],
  }
  if (values['data-dir']) args.dataDir = resolve(values['data-dir'])
  if (values['token-file']) args.tokenFile = resolve(values['token-file'])
  if (values['browsers-dir']) args.browsersDir = resolve(values['browsers-dir'])
  if (values['capture-dir']) args.captureDir = resolve(values['capture-dir'])
  if (values['downloads-dir']) args.downloadsDir = resolve(values['downloads-dir'])
  return args
}
