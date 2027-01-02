// Picks the command. It imports nothing else of the sources by itself, because the rest needs a newer
// Node.js than this file.
import { readFileSync } from 'node:fs'

const USAGE = `Usage:
  tabganger start --foreground [options]   run the engine in this terminal window
  tabganger mcp [options]                  serve the tools for an agent, on stdin and stdout
  tabganger doctor                         say why an agent here can or can't reach Tabganger
  tabganger help                           show this text
  tabganger --version                      show the version

Options for start:
  --data-dir <folder>        profiles, logins, browser and token
  --port <number>            port of the API, 7717 if not given
  --default-profile <name>   profile of a capture that names none
  --capture-dir <folder>     folder for saved captures
  --verbose                  show every line of the log

Options for mcp:
  --question-wait <minutes>   how long a call may wait for your answers, 1 to 20,
                              2 minutes for each question if not given
  --capture-dir <folder>      full path of the folder for the files of the tool
                              capture, which is there only with this option

Variables for mcp and doctor:
  TABGANGER_URL         address of the API, http://127.0.0.1:7717 if not set
  TABGANGER_TOKEN_FILE  file with the token
  TABGANGER_TOKEN       the token itself, used when TABGANGER_TOKEN_FILE is not set
`

const [command, ...rest] = process.argv.slice(2)
if (command === 'start') {
  const { start } = await import('./start.ts')
  const problem = start(rest)
  if (problem !== null) refuse(`${problem}\n\n`)
} else if (command === 'mcp') {
  const { runMcp } = await import('./mcp.ts')
  const problem = runMcp(rest, version())
  if (problem !== null) refuse(`${problem}\n\n`)
} else if (command === 'doctor') {
  const { runDoctor } = await import('./doctor.ts')
  const problem = await runDoctor(rest, version())
  if (problem !== null) refuse(`${problem}\n\n`)
} else if (command === 'help') {
  process.stdout.write(USAGE)
} else if (command === '--version') {
  process.stdout.write(`${version()}\n`)
} else {
  refuse()
}

function version(): string {
  const { version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }
  return version
}

function refuse(reason = ''): void {
  process.stderr.write(reason + USAGE)
  process.exitCode = 2
}
