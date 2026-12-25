// Runs on Node.js 20.3, so it imports only the client and the file that makes a text safe to print.
import { lookup } from 'node:dns/promises'
import { existsSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { doctor } from '../client/doctor.ts'
import { call } from '../client/http.ts'
import { readText } from '../client/settings.ts'
import { quoted, visible } from './visible.ts'

/** A word of the command line in a message is cut after this many characters. */
const MAX_SHOWN_WORD = 100
const MAX_WIDTH = 100

/** Checks the way to the engine and sets the exit code. Returns what is wrong with the options, or null. */
export async function runDoctor(argv: string[], version: string): Promise<string | null> {
  const { tokens } = parseArgs({ args: argv, options: {}, strict: false, allowPositionals: true, tokens: true })
  for (const token of tokens) {
    if (token.kind === 'positional') return `There is nothing to do with "${shown(token.value)}".`
    if (token.kind === 'option') return `There is no option ${shown(token.rawName)}.`
  }
  const print = (text: string): void => void process.stdout.write(`${text}\n`)
  const width = Math.min(process.stdout.columns ?? MAX_WIDTH, MAX_WIDTH)
  const isReached = await doctor(
    {
      env: process.env,
      readFile: readText,
      exists: existsSync,
      lookup: async (host) => (await lookup(host)).address,
      call,
      version,
    },
    { line: (text) => print(visible(text)), quote: (text) => print(quoted(text, width).join('\n')) },
  )
  if (!isReached) process.exitCode = 1
  return null
}

function shown(word: string): string {
  return visible(word.slice(0, MAX_SHOWN_WORD))
}
