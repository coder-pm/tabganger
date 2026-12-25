import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { DEFAULT_PORT, defaultDataDir, MIN_TOKEN_LENGTH, tokenFileIn } from './defaults.ts'

export interface Address {
  /** Without the brackets of an IPv6 address. */
  host: string
  port: number
  source: 'TABGANGER_URL' | 'default'
}

export interface Token {
  value: string
  source: 'TABGANGER_TOKEN_FILE' | 'TABGANGER_TOKEN' | 'default'
  /** Null when the token itself was in the environment. */
  file: string | null
}

export interface Connection {
  address: Address
  /** Null sends none. */
  token: Token | null
}

export type ReadFile = (path: string) => string

/** What is wrong with the address or the token, in words for the user. It never holds the token. */
export class SettingsError extends Error {}

/** What Node.js refuses to send in a header. */
const UNSENDABLE = /[^\t\x20-\x7e\x80-\xff]/

/** Many times the length of a token. */
const MAX_FILE_BYTES = 4_096
const TOO_LARGE = 'EFBIG'

/**
 * Where the engine is and the token for it, each with its source. A source that is set and can't be used is
 * a SettingsError and the next one is not tried. The token file is read each time.
 */
export function findEngine(env: NodeJS.ProcessEnv = process.env, readFile: ReadFile = readText): Connection & { token: Token } {
  const address = findAddress(env)
  return { address, token: findToken(address, env, readFile) }
}

export function findAddress(env: NodeJS.ProcessEnv): Address {
  const { TABGANGER_URL: given } = env
  if (given === undefined) return { host: '127.0.0.1', port: DEFAULT_PORT, source: 'default' }
  // The value stays out of the messages, because a wrong one can hold a password or the token.
  checkFilledIn('TABGANGER_URL', given)
  let url: URL
  try {
    url = new URL(given)
  } catch {
    throw wrongAddress('is not an address')
  }
  if (url.protocol !== 'http:') throw wrongAddress('does not begin with http://')
  if (url.username !== '' || url.password !== '') throw wrongAddress('holds a user name or a password')
  if (url.pathname !== '/' || /[?#]/.test(given)) throw wrongAddress('holds more than a host and a port')
  if (url.port === '0') throw wrongAddress('has the port 0')
  return { host: url.hostname.replace(/^\[|\]$/g, ''), port: Number(url.port || 80), source: 'TABGANGER_URL' }
}

/**
 * The engine listens only on 127.0.0.1. The name can lead to ::1 first, where any program of the computer
 * can listen on the same port.
 */
export function hostToCall({ host }: Address): string {
  return host === 'localhost' ? '127.0.0.1' : host
}

export function findToken(address: Address, env: NodeJS.ProcessEnv, readFile: ReadFile = readText): Token {
  const { TABGANGER_TOKEN_FILE: file, TABGANGER_TOKEN: given } = env
  if (file !== undefined) {
    checkFilledIn('TABGANGER_TOKEN_FILE', file)
    // Somebody who mixed up the two variables has put the token here.
    if (!isAbsolute(file)) {
      throw new SettingsError(
        'TABGANGER_TOKEN_FILE must hold the full path of the token file. Its value is not a full path. It is not shown here, because it may be the token itself. The token itself goes into TABGANGER_TOKEN.',
      )
    }
    return { value: tokenFrom(file, 'TABGANGER_TOKEN_FILE', readFile), source: 'TABGANGER_TOKEN_FILE', file }
  }
  if (given !== undefined) {
    checkFilledIn('TABGANGER_TOKEN', given)
    return { value: checkToken(given, 'TABGANGER_TOKEN'), source: 'TABGANGER_TOKEN', file: null }
  }
  // The token of this computer opens the logins of this computer. No other one gets to see it.
  if (address.host !== '127.0.0.1' && address.host !== 'localhost') {
    throw new SettingsError(
      'TABGANGER_TOKEN_FILE and TABGANGER_TOKEN are not set. Set one of them. The token file of this computer is used only when the address is 127.0.0.1 or localhost.',
    )
  }
  const own = tokenFileIn(defaultDataDir(process.platform, env))
  return { value: tokenFrom(own, 'default', readFile), source: 'default', file: own }
}

/** The text of a small file. A link is followed, because a mounted secret often is one. */
export function readText(path: string): string {
  // Opening a named pipe would wait for somebody who writes to it. Windows has no such flag.
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile()) throw Object.assign(new Error('not a file'), { code: 'not a file' })
    if (stat.size > MAX_FILE_BYTES) throw Object.assign(new Error('too large'), { code: TOO_LARGE })
    return readFileSync(fd, 'utf8')
  } finally {
    closeSync(fd)
  }
}

function checkFilledIn(name: string, value: string): void {
  if (value.includes('${')) {
    throw new SettingsError(`${name} still holds \${. The agent program did not fill it in, because the variable was not set where the agent started.`)
  }
  if (value.trim() === '') throw new SettingsError(`${name} is set but empty. Give it a value or remove it.`)
}

function wrongAddress(what: string): SettingsError {
  return new SettingsError(`TABGANGER_URL ${what}. Use an address like http://127.0.0.1:${DEFAULT_PORT} without a path.`)
}

function tokenFrom(file: string, source: 'TABGANGER_TOKEN_FILE' | 'default', readFile: ReadFile): string {
  const isDefault = source === 'default'
  const who = `The token file ${file}, ${isDefault ? 'the default on this computer' : `named in ${source}`},`
  let text: string
  try {
    text = readFile(file)
  } catch (error) {
    const { code = 'unknown error' } = error as NodeJS.ErrnoException
    if (code === TOO_LARGE) throw new SettingsError(`${who} is larger than 4,096 bytes. It must hold nothing but the token of Tabganger.`)
    if (code !== 'ENOENT') throw new SettingsError(`${who} can't be read (${code}). Check that it is a file and that you may read it.`)
    const next = isDefault ? 'Start Tabganger on this computer or set TABGANGER_TOKEN_FILE.' : 'Check the path. In a container the file must be mounted there.'
    throw new SettingsError(`${who} is missing. ${next}`)
  }
  return checkToken(text, who)
}

function checkToken(text: string, who: string): string {
  const token = text.trim()
  if (token === '') throw new SettingsError(`${who} is empty. It must hold the token of Tabganger.`)
  if (token.length < MIN_TOKEN_LENGTH) {
    throw new SettingsError(`${who} holds fewer than ${MIN_TOKEN_LENGTH} characters. Copy the whole token of Tabganger.`)
  }
  if (UNSENDABLE.test(token)) {
    throw new SettingsError(`${who} holds a line break or a character that no token has. Copy the token of Tabganger again.`)
  }
  return token
}
