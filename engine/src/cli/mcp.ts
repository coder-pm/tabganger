// Runs on Node.js 20.3, so it imports only the client and the file that makes a text safe to print.
import { Console } from 'node:console'
import { isAbsolute } from 'node:path'
import { parseArgs } from 'node:util'
import { serveMcp } from '../client/mcp.ts'
import { shownWord, visible } from './visible.ts'

const MAX_MINUTES = 20
const MAX_FOLDER = 1_000

/** Serves the tools on stdin and stdout until stdin ends. Returns what is wrong with the options, or null. */
export function runMcp(argv: string[], version: string): string | null {
  const { tokens } = parseArgs({ args: argv, options: { 'question-wait': { type: 'string' }, 'capture-dir': { type: 'string' } }, strict: false, allowPositionals: true, tokens: true })
  let questionMinutes: number | null = null
  let captureDir: string | null = null
  for (const token of tokens) {
    // It can be the token.
    if (token.kind === 'positional') return '`tabganger mcp` takes no words after it.'
    if (token.kind !== 'option') continue
    if (token.name === 'capture-dir') {
      captureDir = token.value ?? ''
      // The folder is looked at when the first file is written. It can be on a disk that is not there yet.
      // The agent gets the path of each file as a text. A path that is not printed as it is would lead to no file.
      if (!isAbsolute(captureDir) || captureDir.length > MAX_FOLDER || visible(captureDir) !== captureDir) {
        return `--capture-dir must be the full path of a folder, with at most ${MAX_FOLDER} characters. A character that can't be seen and nine or more spaces in a row are not taken.`
      }
      continue
    }
    if (token.name !== 'question-wait') return `There is no option ${shownWord(token.rawName)}.`
    questionMinutes = /^\d+$/.test(token.value ?? '') ? Number(token.value) : 0
    if (questionMinutes < 1 || questionMinutes > MAX_MINUTES) {
      return `--question-wait must be a whole number of minutes from 1 to ${MAX_MINUTES}.`
    }
  }
  // Without a listener the next line of the log would end the server when nobody reads stderr any more. Only that
  // line is lost and the agent keeps its tools.
  process.stderr.on('error', () => {})
  // Stdout is for the protocol. The library prints its own messages with console.
  globalThis.console = new Console(process.stderr, process.stderr)
  serveMcp({
    version,
    questionMinutes,
    captureDir,
    visible,
    // Its message can quote what the agent has sent.
    report: ({ name }) => process.stderr.write(`tabganger mcp: a message could not be read or sent (${name})\n`),
  })
  return null
}
