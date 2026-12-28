// A stand-in for the engine that misbehaves on request.
//
// `configure` names a data folder. The file behaviour.json in it can set:
//   configure       "silent": no reply. "refuse": an error reply
//   crashes         exit with code 1 after `configure` for this many starts
//   startState      false: no first state
//   settings        "silent": no reply to `settings.update`. "exit": the process ends
//   replaced        the names in `replaced` of each reply to `settings.update`
//   answers         "late": the question is gone when its answer arrives
//   browser         the browser status of the first state
//   ignoreShutdown  neither `shutdown` nor a closed stdin ends the process
//   ignoreSigterm   SIGTERM does not end the process
//
// A default profile other than p_aaaaaaaaaaaa and a capture folder named "refused" are refused. Every
// message goes into the file `messages`.
//
// The name in `profiles.create` picks what happens next, see `create` below.
import { appendFileSync, closeSync, existsSync, readFileSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

let behaviour = {}
let token = ''
let folder = ''
let approvals = []
let profiles = [
  {
    id: 'p_aaaaaaaaaaaa',
    name: 'work',
    askBeforeSubmit: true,
    createdAt: '2026-12-23T21:00:00.000Z',
    status: 'stopped',
    pid: null,
  },
]

// A test that fails must not leave this process behind.
setTimeout(() => process.exit(9), 60_000).unref()

const print = (text) => writeSync(1, text)
const send = (message) => print(`${JSON.stringify(message)}\n`)
const reply = (id, result = {}) => send({ type: 'reply', id, ok: true, result })
const refuse = (id, code, message) => send({ type: 'reply', id, ok: false, error: { code, message } })
const log = (text) => writeSync(2, text)
const sendState = (status = 'ready') =>
  send({
    type: 'state',
    engine: { version: '0.0.1', protocol: 1 },
    browser: { status, progress: null, error: null },
    api: { listening: false, port: 7717, error: null },
    profiles,
    attention: [],
    approvals,
  })

/** The reason the settings are refused, or nothing. */
function problem({ captureDir, defaultProfile }) {
  if (captureDir?.endsWith('/refused')) return 'The capture folder is inside the data folder.'
  if (defaultProfile && !profiles.some(({ id }) => id === defaultProfile)) return 'The default profile does not exist.'
}

function configure(message) {
  const { id, dataDir } = message
  folder = dataDir
  const file = join(dataDir, 'behaviour.json')
  if (existsSync(file)) behaviour = JSON.parse(readFileSync(file, 'utf8'))
  appendFileSync(join(dataDir, 'starts'), 'x')

  if (behaviour.ignoreSigterm) process.on('SIGTERM', () => log('got SIGTERM\n'))
  if (behaviour.configure === 'silent') return
  if (behaviour.configure === 'refuse') return refuse(id, 'bad_request', 'The field "token" must be longer.')
  if (readFileSync(join(dataDir, 'starts'), 'utf8').length <= (behaviour.crashes ?? 0)) process.exit(1)
  if (problem(message)) return refuse(id, 'bad_request', problem(message))
  reply(id, { version: '0.0.1', protocol: 1, dataDir })
  if (behaviour.startState !== false) sendState(behaviour.browser)
}

function create(id, name) {
  const [action, value] = name.split(':')
  switch (action) {
    case 'refuse':
      return refuse(id, 'name_taken', 'Another profile already has this name.')
    case 'silent':
      return
    case 'unknown-message':
      send({ type: 'weather', sun: true })
      return reply(id)
    case 'garbage':
      print('this is not JSON\n')
      return reply(id)
    case 'log':
      log('first line\nsecond line\n')
      return reply(id)
    case 'leaks': {
      const places = [...process.argv, ...process.execArgv, ...Object.values(process.env)]
      log(`arguments=${process.argv.length - 2} leaked=${places.some((place) => place.includes(token))}\n`)
      return reply(id)
    }
    case 'environment':
      log(`${JSON.stringify(process.env)}\n`)
      return reply(id)
    case 'deleting':
    case 'gone':
      profiles = action === 'gone' ? [] : profiles.map((profile) => ({ ...profile, status: 'deleting' }))
      sendState()
      return reply(id)
    // `ask:lost` leaves the question itself out, so that only the state has it.
    case 'ask': {
      const request = {
        requestId: `r_${approvals.length + 1}`,
        kind: 'submit',
        profileId: 'p_aaaaaaaaaaaa',
        profileName: 'work',
        url: 'https://example.com/',
        expiresAt: '2026-12-23T21:01:00.000Z',
        summary: { target: 'https://example.com/', method: 'POST', submitter: null, fields: [] },
      }
      if (value !== 'lost') send({ type: 'approval.request', ...request })
      approvals.push({ ...request, summary: {} })
      sendState()
      return reply(id)
    }
    case 'withdraw':
      send({ type: 'approval.closed', requestId: approvals.shift().requestId, reason: 'client_gone' })
      sendState()
      return reply(id)
    case 'approval': {
      const requestId = 'r_example'
      send({
        type: 'approval.request',
        requestId,
        kind: 'submit',
        profileId: 'p_aaaaaaaaaaaa',
        profileName: 'work',
        url: 'https://example.com/',
        expiresAt: '2026-12-23T21:01:00.000Z',
        summary: {},
      })
      send({ type: 'approval.closed', requestId, reason: 'stale' })
      return reply(id)
    }
    case 'exit':
      if (value === '2' || value === '3') send({ type: 'fatal', code: 'profiles_corrupt', message: 'The list is damaged.' })
      log('no line ending at the end')
      return process.exit(Number(value))
    case 'exit-silently':
      return process.exit(Number(value))
    case 'signal':
      return process.kill(process.pid, value)
    case 'close-stdin':
      // The process lives on and nobody reads its stdin.
      closeSync(0)
      reply(id)
      return setInterval(() => {}, 1000)
    default:
      return reply(id)
  }
}

const lines = createInterface({ input: process.stdin })
lines.on('line', (line) => {
  const message = JSON.parse(line)
  const { token: _, ...shown } = message
  const target = message.dataDir ?? folder
  if (target) appendFileSync(join(target, 'messages'), `${JSON.stringify(shown)}\n`)
  switch (message.type) {
    case 'configure':
      token = message.token
      return configure(message)
    case 'profiles.create':
      return create(message.id, message.name)
    case 'shutdown':
      if (behaviour.ignoreShutdown) return
      reply(message.id)
      return process.exit(0)
    case 'settings.update':
      if (behaviour.settings === 'silent') return
      if (behaviour.settings === 'exit') return process.exit(1)
      if (problem(message)) return refuse(message.id, 'bad_request', problem(message))
      if (message.token) token = message.token
      return reply(message.id, behaviour.replaced && { replaced: behaviour.replaced })
    case 'approval.resolve':
      // What the engine sent before it read the answer.
      sendState()
      if (behaviour.answers === 'late') refuse(message.id, 'approval_not_found', 'This question is no longer open.')
      approvals = approvals.filter(({ requestId }) => requestId !== message.requestId)
      sendState()
      if (behaviour.answers !== 'late') reply(message.id)
      return
    default:
      if (folder) appendFileSync(join(folder, 'commands'), `${message.type}\n`)
      return reply(message.id)
  }
})
lines.on('close', () => {
  if (behaviour.ignoreShutdown) setInterval(() => {}, 1000)
  else process.exit(0)
})
