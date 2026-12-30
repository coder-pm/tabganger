import { isAbsolute } from 'node:path'
import type { ChallengeKind } from './challenge.ts'
import type { BrowserKind } from './profiles.ts'

export const PROTOCOL_VERSION = 1
export const MIN_TOKEN_LENGTH = 32
export const MAX_LINE_BYTES = 1024 * 1024

export const ERROR_CODES = [
  'bad_request',
  'not_configured',
  'already_configured',
  'unknown_command',
  'profile_not_found',
  'name_invalid',
  'name_taken',
  'browser_missing',
  'browser_launch_failed',
  'delete_incomplete',
  'approval_not_found',
  'port_in_use',
  'shutting_down',
  'internal',
] as const

export type ErrorCode = (typeof ERROR_CODES)[number]

export const FATAL_CODES = [
  'configure_missing',
  'protocol_unsupported',
  'line_too_long',
  'data_dir_in_use',
  'data_dir_managed',
  'data_dir_unusable',
  'token_file_invalid',
  'profiles_corrupt',
] as const

export type FatalCode = (typeof FATAL_CODES)[number]

export interface SettingsFields {
  token?: string
  port?: number
  captureDir?: string
  /** A profile id. Null clears it. */
  defaultProfile?: string | null
}

export type ConfigureCommand = {
  type: 'configure'
  id: string
  protocol: typeof PROTOCOL_VERSION
  token: string
  port: number
  dataDir?: string
  captureDir?: string
  downloadsDir?: string
  defaultProfile?: string | null
}

export type Command =
  | ConfigureCommand
  | { type: 'profiles.list'; id: string }
  /** Without `browser` the profile runs in the browser of Tabganger. */
  | { type: 'profiles.create'; id: string; name: string; browser?: BrowserKind }
  | { type: 'profiles.rename'; id: string; profileId: string; name: string }
  /** With at least one of the two settings. */
  | { type: 'profiles.update'; id: string; profileId: string; askBeforeSubmit?: boolean; headless?: boolean }
  | { type: 'profiles.delete'; id: string; profileId: string }
  | { type: 'profile.open'; id: string; profileId: string }
  | { type: 'profile.close'; id: string; profileId: string }
  | { type: 'browser.install'; id: string }
  | ({ type: 'settings.update'; id: string } & SettingsFields)
  | { type: 'approval.resolve'; id: string; requestId: string; allow: boolean }
  | { type: 'shutdown'; id: string }

export type CommandType = Command['type']

export const PROFILE_STATUSES = ['stopped', 'starting', 'running', 'closing', 'deleting'] as const

export type ProfileStatus = (typeof PROFILE_STATUSES)[number]

export const BROWSER_STATUSES = ['missing', 'installing', 'ready', 'failed'] as const

export interface ProfileView {
  id: string
  name: string
  askBeforeSubmit: boolean
  /** The setting. The browser that runs now can have been started in the other way. */
  headless: boolean
  /** The browser runs and has a window. */
  hasWindow: boolean
  browser: BrowserKind
  createdAt: string
  status: ProfileStatus
  pid: number | null
}

export interface BrowserView {
  status: (typeof BROWSER_STATUSES)[number]
  progress: number | null
  error: string | null
}

/** A tab in which the user has to do something. */
export interface AttentionEntry {
  kind: 'challenge'
  /** Who shows the challenge, for example `cloudflare`. */
  challenge: ChallengeKind
  profileId: string
  tabId: string
  /** Origin and path. */
  url: string
  since: string
}

export interface ApprovalRequest {
  requestId: string
  kind: 'profile.delete' | 'profile.rename' | 'submit' | 'upload'
  profileId: string
  profileName: string
  url: string | null
  expiresAt: string
  summary: Record<string, unknown>
}

export interface StateMessage {
  type: 'state'
  engine: { version: string; protocol: number }
  browser: BrowserView
  api: { listening: boolean; port: number; error: string | null }
  profiles: ProfileView[]
  attention: AttentionEntry[]
  approvals: ApprovalRequest[]
}

export type ReplyMessage =
  | { type: 'reply'; id: string; ok: true; result: Record<string, unknown> }
  | { type: 'reply'; id: string; ok: false; error: { code: ErrorCode; message: string } }

export const APPROVAL_CLOSED_REASONS = [
  'timeout',
  'client_gone',
  'tab_closed',
  'profile_closed',
  'stale',
  'token_changed',
  'shutdown',
] as const

export type ApprovalClosedReason = (typeof APPROVAL_CLOSED_REASONS)[number]

export type EngineMessage =
  | ReplyMessage
  | StateMessage
  | { type: 'fatal'; code: FatalCode; message: string }
  | ({ type: 'approval.request' } & ApprovalRequest)
  | { type: 'approval.closed'; requestId: string; reason: ApprovalClosedReason }

export type ParsedLine =
  | { kind: 'command'; command: Command }
  /** `type` is null when the command is unknown. */
  | { kind: 'invalid'; id: string; type: CommandType | null; code: ErrorCode; message: string }
  /** A `configure` from an app of another version. Its other fields may differ too. */
  | { kind: 'other_protocol'; id: string; type: 'configure' }
  /** No id to answer to. */
  | { kind: 'unanswerable' }

interface Field {
  test: (value: unknown) => boolean
  expected: string
  optional?: boolean
}

const text: Field = { test: (v) => typeof v === 'string' && v !== '', expected: 'a text' }
const flag: Field = { test: (v) => typeof v === 'boolean', expected: 'true or false' }
const protocol: Field = { test: (v) => v === PROTOCOL_VERSION, expected: `the number ${PROTOCOL_VERSION}` }
const path: Field = { test: (v) => typeof v === 'string' && isAbsolute(v), expected: 'an absolute path' }
const token: Field = {
  test: (v) => typeof v === 'string' && v.length >= MIN_TOKEN_LENGTH,
  expected: `a text of at least ${MIN_TOKEN_LENGTH} characters`,
}
const port: Field = {
  test: (v) => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 65535,
  expected: 'a whole number from 1 to 65535',
}
const browser: Field = { test: (v) => v === 'own' || v === 'chrome', expected: '"own" or "chrome"' }
const textOrNull: Field = { test: (v) => v === null || text.test(v), expected: 'a text or null' }

const optional = (field: Field): Field => ({ ...field, optional: true })

const FIELDS: Record<CommandType, Record<string, Field>> = {
  configure: {
    protocol,
    token,
    port,
    dataDir: optional(path),
    captureDir: optional(path),
    downloadsDir: optional(path),
    defaultProfile: optional(textOrNull),
  },
  'profiles.list': {},
  // An empty name is answered with name_invalid, so it passes here.
  'profiles.create': { name: { test: (v) => typeof v === 'string', expected: 'a text' }, browser: optional(browser) },
  'profiles.rename': {
    profileId: text,
    name: { test: (v) => typeof v === 'string', expected: 'a text' },
  },
  'profiles.update': { profileId: text, askBeforeSubmit: optional(flag), headless: optional(flag) },
  'profiles.delete': { profileId: text },
  'profile.open': { profileId: text },
  'profile.close': { profileId: text },
  'browser.install': {},
  'settings.update': {
    token: optional(token),
    port: optional(port),
    captureDir: optional(path),
    defaultProfile: optional(textOrNull),
  },
  'approval.resolve': { requestId: text, allow: flag },
  shutdown: {},
}

/** Checks one line from the app. Messages name fields and never repeat a value. */
export function parseCommand(line: string): ParsedLine {
  let value: unknown
  try {
    value = JSON.parse(line)
  } catch {
    return { kind: 'unanswerable' }
  }
  if (typeof value !== 'object' || value === null) return { kind: 'unanswerable' }
  const message = value as Record<string, unknown>
  const { id, type } = message
  if (typeof id !== 'string') return { kind: 'unanswerable' }
  if (typeof type !== 'string') {
    return { kind: 'invalid', id, type: null, code: 'bad_request', message: 'The field "type" must be a text.' }
  }
  if (!Object.hasOwn(FIELDS, type)) {
    return { kind: 'invalid', id, type: null, code: 'unknown_command', message: 'The engine does not know this command.' }
  }
  const known = type as CommandType
  if (known === 'configure' && message.protocol !== undefined && !protocol.test(message.protocol)) {
    return { kind: 'other_protocol', id, type: known }
  }
  const command: Record<string, unknown> = { type, id }
  for (const [name, field] of Object.entries(FIELDS[known])) {
    if (message[name] === undefined && field.optional) continue
    if (!field.test(message[name])) {
      return {
        kind: 'invalid',
        id,
        type: known,
        code: 'bad_request',
        message: `The field "${name}" must be ${field.expected}.`,
      }
    }
    command[name] = message[name]
  }
  if (known === 'profiles.update' && command.askBeforeSubmit === undefined && command.headless === undefined) {
    return { kind: 'invalid', id, type: known, code: 'bad_request', message: 'The command needs the field "askBeforeSubmit" or "headless".' }
  }
  return { kind: 'command', command: command as Command }
}

export function encodeMessage(message: EngineMessage): string {
  return `${JSON.stringify(message)}\n`
}

/** Splits a byte stream into lines. A line over the limit is reported once and skipped. */
export class LineReader {
  readonly #onLine: (line: string, bytes: number) => void
  readonly #onTooLong: () => void
  readonly #limit: number
  #chunks: Buffer[] = []
  #size = 0
  #skipping = false

  constructor(
    onLine: (line: string, bytes: number) => void,
    onTooLong: () => void,
    limit: number = MAX_LINE_BYTES,
  ) {
    this.#onLine = onLine
    this.#onTooLong = onTooLong
    this.#limit = limit
  }

  push(chunk: Buffer): void {
    let start = 0
    for (;;) {
      const end = chunk.indexOf(0x0a, start)
      this.#add(chunk.subarray(start, end === -1 ? undefined : end))
      if (end === -1) return
      this.#finishLine()
      start = end + 1
    }
  }

  #add(part: Buffer): void {
    if (this.#skipping) return
    this.#size += part.length
    if (this.#size > this.#limit) {
      this.#skipping = true
      this.#chunks = []
      this.#onTooLong()
      return
    }
    this.#chunks.push(part)
  }

  #finishLine(): void {
    // Joined as bytes first: a character can be split across two chunks.
    const line = Buffer.concat(this.#chunks)
    const skipped = this.#skipping
    this.#chunks = []
    this.#size = 0
    this.#skipping = false
    if (!skipped) this.#onLine(line.toString('utf8'), line.length)
  }
}
