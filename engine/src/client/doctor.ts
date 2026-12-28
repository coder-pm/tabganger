import { isIP } from 'node:net'
import { dirname, join } from 'node:path'
import type { Listener } from './first-call.ts'
import { FIRST_CALL_MS, whoListens } from './first-call.ts'
import type { Answer, Call } from './http.ts'
import { ANSWER_TOO_LARGE, CONNECT_TIMEOUT } from './http.ts'
import type { Address, Connection, ReadFile, Token } from './settings.ts'
import { findAddress, findToken, hostToCall, SettingsError } from './settings.ts'

const DOCKER_HOST = 'host.docker.internal'
const DOCKER_SOCKET = '/var/run/docker.sock'

const REPLACE_TOKEN =
  'To replace the token, start Tabganger (with `--port` when the port is taken), type `token new` at its prompt and give the new token to the agent.'
const ANOTHER_PROGRAM = `Another program answers on this port, not Tabganger. If a tool call went there, that program has seen the token. ${REPLACE_TOKEN}`

/** How many addresses of a name are listed. */
const MAX_ADDRESSES = 3

/** What the checks see of this computer. */
export interface Place {
  env: NodeJS.ProcessEnv
  readFile: ReadFile
  exists: (path: string) => boolean
  /** Returns every IP address of a name or fails. */
  lookup: (host: string) => Promise<string[]>
  call: (connection: Connection, call: Call) => Promise<Answer>
  /** The version of this command. */
  version: string
  answerMs?: number
}

export interface Output {
  /** Can hold a text from a file, the environment or the network. */
  line: (text: string) => void
  /** Nothing but a text from somewhere else. */
  quote: (text: string) => void
}

/** The end of the checks, with the name of the one that failed and what to do. */
class Failure extends Error {
  readonly check: string

  constructor(check: string, message: string) {
    super(message)
    this.check = check
  }
}

/** Says why an agent here can or can't reach the engine. True when the engine took the token. */
export async function doctor(place: Place, output: Output): Promise<boolean> {
  try {
    await runChecks(place, output)
    return true
  } catch (error) {
    if (!(error instanceof Failure)) throw error
    output.line(`${error.check}: failed. ${error.message}`)
    return false
  }
}

/** Whether this process runs in a container. */
export function isContainer({ env, exists, readFile }: Pick<Place, 'env' | 'exists' | 'readFile'>): boolean {
  // Docker, Podman and Kubernetes.
  if (exists('/.dockerenv') || exists('/run/.containerenv') || env.KUBERNETES_SERVICE_HOST !== undefined) return true
  try {
    return /docker|containerd|kubepods/.test(readFile('/proc/1/cgroup'))
  } catch {
    return false
  }
}

async function runChecks(place: Place, { line, quote }: Output): Promise<void> {
  const address = orFail('Address', () => findAddress(place.env))
  line(`Address: ok. http://${isIP(address.host) === 6 ? `[${address.host}]` : address.host}:${address.port}, ${addressSource(address)}.`)

  const token = orFail('Token', () => findToken(address, place.env, place.readFile))
  line(`Token: ok. It comes from ${tokenSource(token)}.`)

  const ips = await resolveName(address, place)
  line(`Name: ok. ${aboutName(address, ips)}.`)

  const answerMs = place.answerMs ?? FIRST_CALL_MS
  // First without the token: another program that listens there must not get it.
  const found = await whoListens(address, place.call, { answerMs })
  if (found.who === 'nobody') throw new Failure('Port', noConnection(found.code, address, ips, place))
  line(`Port: ok. Something listens on ${address.port}.`)
  if (found.who !== 'tabganger') throw new Failure('Tabganger', notTabganger(found.who, address, answerMs))
  line('Tabganger: ok. It answers on this port.')

  const get = (path: string): Promise<Answer> => place.call({ address, token }, { method: 'GET', path, answerMs })
  const status = await get('/v1/status')
  const version = status.status === 200 ? field(status.body, 'version') : null
  if (status.status !== 200 || typeof version !== 'string') throw new Failure('Access', refusal(status, isContainer(place)))
  line('Access: ok. Tabganger accepts the token.')

  line(`Engine: version ${version}`)
  line(`This command: version ${place.version}`)
  if (version !== place.version) line('Warning: the two versions differ. Use the same one on both sides.')
  line(`Browser: ${browserState(field(status.body, 'browser'))}`)
  const list = await get('/v1/profiles')
  const profiles = list.status === 200 ? field(list.body, 'profiles') : null
  if (list.status !== 200) line('Profiles: the list did not arrive.')
  else if (!Array.isArray(profiles)) line('Profiles: the answer is not a list that this command knows.')
  else {
    line(profiles.length === 0 ? 'Profiles: none' : 'Profiles:')
    for (const profile of profiles) quote(textOf(field(profile, 'name')))
  }

  // On the host itself every program of the user reaches the data folder anyway.
  if (!isContainer(place)) return
  if (place.exists(DOCKER_SOCKET)) {
    line(`Warning: this place has a Docker socket, ${DOCKER_SOCKET}. A program here can start containers on the host and so reach everything Tabganger keeps.`)
  }
  if (token.file !== null && place.exists(join(dirname(token.file), 'profiles'))) {
    line('Warning: the folder of the token file also holds the profiles. Mount only the token file, read-only. Never mount its folder.')
  }
}

function orFail<T>(check: string, find: () => T): T {
  try {
    return find()
  } catch (error) {
    if (error instanceof SettingsError) throw new Failure(check, error.message)
    throw error
  }
}

function addressSource({ source }: Address): string {
  return source === 'default' ? 'the default because TABGANGER_URL is not set' : `from ${source}`
}

function tokenSource({ source, file }: Token): string {
  if (source === 'default') return `the file ${file}, the default on this computer`
  return file === null ? source : `the file ${file}, named in ${source}`
}

async function resolveName(address: Address, { lookup }: Place): Promise<string[]> {
  const { host, port } = address
  if (isIP(hostToCall(address)) !== 0) return [hostToCall(address)]
  try {
    return await lookup(host)
  } catch {
    const docker = `With Docker on Linux without Docker Desktop, start the container with \`--network host\` and use \`http://127.0.0.1:${port}\`. The container then shares the network of the host and can reach every local service there.`
    throw new Failure('Name', `The name ${host} does not resolve here. ${host === DOCKER_HOST ? docker : 'Check TABGANGER_URL.'}`)
  }
}

function aboutName(address: Address, ips: string[]): string {
  const { host } = address
  if (isIP(host) !== 0) return `${host} is an IP address`
  if (hostToCall(address) !== host) return `${host} is taken as ${hostToCall(address)}, where Tabganger listens`
  // The connection can go to any of them.
  const shown = ips.slice(0, MAX_ADDRESSES)
  const last = ips.length > MAX_ADDRESSES ? `${ips.length - MAX_ADDRESSES} more` : shown.pop()
  return `${host} is ${shown.length === 0 ? last : `${shown.join(', ')} and ${last}`}`
}

function noConnection(code: string, { port }: Address, ips: string[], place: Place): string {
  if (code === CONNECT_TIMEOUT || code === 'ETIMEDOUT') return 'No answer. A firewall of this place may block the address.'
  if (code !== 'ECONNREFUSED') return `The connection failed with the error ${code}.`
  const what = 'Nothing listens there, or a firewall of this place refuses the address.'
  if (ips.some(isThisPlace) && isContainer(place)) {
    return `${what} If this container has its own network, set \`TABGANGER_URL\` to \`http://${DOCKER_HOST}:${port}\`. If it uses the network of the host, start Tabganger on the host.`
  }
  return `${what} Start Tabganger on the host with \`tabganger start --foreground\`.`
}

function isThisPlace(ip: string): boolean {
  return /^(127\.|0\.0\.0\.0$|::1?$)/.test(ip)
}

function notTabganger(who: Exclude<Listener, 'tabganger'>, { port }: Address, answerMs: number): string {
  switch (who) {
    case 'another port':
      return `Tabganger answers but takes no request for the port ${port}. It listens on another port and something passes this one on to it. Use the same port on both sides.`
    case 'silent':
      return `Something took the connection and gave no answer in ${Math.round(answerMs / 1000)} seconds. If Tabganger runs in a terminal window, its output may be held. Press Ctrl+Q in that window. If it does not, another program listens on this port.`
    case 'closed':
      return 'Something took the connection and closed it without an answer. If this port is passed on from another place, Tabganger may not be running behind it. Start Tabganger and run this again.'
    case 'another program':
      return ANOTHER_PROGRAM
  }
}

function refusal(answer: Answer, isInContainer: boolean): string {
  switch (answer.status) {
    case 401:
      return isInContainer
        ? 'This is not the token of that engine. If you replaced the token, restart the container.'
        : 'This is not the token of that engine. Tabganger prints the path of its token file at its start. Use that file.'
    case 403:
      return 'The engine did not accept the request. Check the port.'
    case 503:
      return 'Tabganger is stopping. Try again when it runs.'
    case null:
      if (answer.code === ANSWER_TOO_LARGE) return ANOTHER_PROGRAM
      return `The engine did not answer the call with the token (${answer.code}). Try again.`
    default:
      return `The engine gave an answer that this command does not know, with the status ${answer.status}. Its log may say more.`
  }
}

function browserState(browser: unknown): string {
  const progress = field(browser, 'progress')
  const percent = typeof progress === 'number' ? `, ${Math.floor(progress * 100)} percent` : ''
  return textOf(field(browser, 'status')) + percent
}

/** What another program sends in the place of a text can be anything. */
function textOf(value: unknown): string {
  return typeof value === 'string' ? value : 'unknown'
}

/** A field of a body that can be anything. */
function field(value: unknown, name: string): unknown {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[name] : undefined
}
