// Stands in for the app: starts a managed engine, opens one profile and prints the two process
// ids. Then it waits to be killed. The first argument is the data folder.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import type { EngineMessage, ProfileView } from '../../src/protocol.ts'
import { configureMessage, engineCommand } from '../helpers/engine-process.ts'
import { BROWSERS_DIR, SANDBOX } from '../helpers/environment.ts'

const [dataDir] = process.argv.slice(2)
assert.ok(dataDir)
const engine = spawn(process.execPath, engineCommand([], { sandbox: SANDBOX, browsersDir: BROWSERS_DIR }), {
  stdio: ['pipe', 'pipe', 'pipe'],
})
engine.stderr.pipe(process.stderr)
const send = (message: Record<string, unknown>): void => void engine.stdin.write(`${JSON.stringify(message)}\n`)

send(configureMessage(dataDir))
send({ type: 'profiles.create', id: 'create', name: 'work' })
createInterface({ input: engine.stdout }).on('line', (line) => {
  const message = JSON.parse(line) as EngineMessage
  if (message.type !== 'reply') return
  if (!message.ok) throw new Error(message.error.code)
  if (message.id === 'create') {
    send({ type: 'profile.open', id: 'open', profileId: (message.result.profile as ProfileView).id })
  }
  if (message.id === 'open') send({ type: 'profiles.list', id: 'list' })
  if (message.id === 'list') {
    const [profile] = message.result.profiles as ProfileView[]
    console.log(JSON.stringify({ enginePid: engine.pid, browserPid: profile?.pid }))
  }
})
