// Picks the command. It imports nothing else of the sources by itself, because the rest needs a newer
// Node.js than this file.
import { readFileSync } from 'node:fs'

const USAGE = `Usage:
  tabganger start --foreground [options]   run the engine in this terminal window
  tabganger help                           show this text
  tabganger --version                      show the version

Options for start:
  --data-dir <folder>   profiles, logins, browser and token
  --port <number>       port of the API, 7717 if not given
  --verbose             show every line of the log
`

const [command, ...rest] = process.argv.slice(2)
if (command === 'start') {
  const { start } = await import('./start.ts')
  const problem = start(rest)
  if (problem !== null) refuse(`${problem}\n\n`)
} else if (command === 'help') {
  process.stdout.write(USAGE)
} else if (command === '--version') {
  const { version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }
  process.stdout.write(`${version}\n`)
} else {
  refuse()
}

function refuse(reason = ''): void {
  process.stderr.write(reason + USAGE)
  process.exitCode = 2
}
