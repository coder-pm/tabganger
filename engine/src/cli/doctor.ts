// Runs on Node.js 20.3, so it imports only the client and the file that makes a text safe to print.
import { lookup } from 'node:dns/promises'
import { existsSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { doctor } from '../client/doctor.ts'
import { call } from '../client/http.ts'
import { readText } from '../client/settings.ts'
import { quoted, shownWord, visible } from './visible.ts'

const MAX_WIDTH = 100

/** Checks the way to the engine and sets the exit code. Returns what is wrong with the options, or null. */
export async function runDoctor(argv: string[], version: string): Promise<string | null> {
  const { tokens } = parseArgs({ args: argv, options: {}, strict: false, allowPositionals: true, tokens: true })
  for (const token of tokens) {
    // It can be the token.
    if (token.kind === 'positional') return '`tabganger doctor` takes no words after it.'
    if (token.kind === 'option') return `There is no option ${shownWord(token.rawName)}.`
  }
  // The reader is gone, as with `doctor | head -1`. The checks go on for the exit code.
  process.stdout.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EPIPE') throw error
  })
  const print = (text: string): void => void process.stdout.write(`${text}\n`)
  const width = Math.min(process.stdout.columns ?? MAX_WIDTH, MAX_WIDTH)
  const isReached = await doctor(
    {
      env: process.env,
      readFile: readText,
      exists: existsSync,
      lookup: async (host) => (await lookup(host, { all: true })).map(({ address }) => address),
      call,
      version,
    },
    { line: (text) => print(visible(text)), quote: (text) => print(quoted(text, width).join('\n')) },
  )
  if (!isReached) process.exitCode = 1
  return null
}
