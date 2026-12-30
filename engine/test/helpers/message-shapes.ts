import assert from 'node:assert/strict'
import { isAbsolute } from 'node:path'
import { CHALLENGE_KINDS } from '../../src/challenge.ts'
import { APPROVAL_CLOSED_REASONS, BROWSER_STATUSES, ERROR_CODES, FATAL_CODES, PROFILE_STATUSES } from '../../src/protocol.ts'

type Check = (value: unknown, path: string) => void

const is =
  (type: string): Check =>
  (value, path) =>
    assert.equal(typeof value, type, path)
const text = is('string')
const flag = is('boolean')
const number = is('number')
const nullable =
  (check: Check): Check =>
  (value, path) => {
    if (value !== null) check(value, path)
  }
const oneOf =
  (...values: unknown[]): Check =>
  (value, path) =>
    assert.ok(values.includes(value), `${path}: ${JSON.stringify(value)}`)
const list =
  (check: Check): Check =>
  (value, path) => {
    assert.ok(Array.isArray(value), path)
    value.forEach((entry, index) => check(entry, `${path}[${index}]`))
  }
/** Exactly these fields, none missing and none extra. */
const object =
  (fields: Record<string, Check>): Check =>
  (value, path) => {
    assert.ok(typeof value === 'object' && value !== null, path)
    assert.deepEqual(Object.keys(value).sort(), Object.keys(fields).sort(), path)
    for (const [name, check] of Object.entries(fields)) {
      check((value as Record<string, unknown>)[name], `${path}.${name}`)
    }
  }
const anyObject: Check = (value, path) => assert.ok(typeof value === 'object' && value !== null, path)

const time: Check = (value, path) => assert.equal(new Date(String(value)).toISOString(), value, path)

const profile = object({
  id: (value, path) => assert.match(String(value), /^p_[a-z2-7]{12}$/, path),
  name: text,
  askBeforeSubmit: flag,
  headless: flag,
  hasWindow: flag,
  browser: oneOf('own', 'chrome'),
  createdAt: time,
  status: oneOf(...PROFILE_STATUSES),
  pid: nullable(number),
})

const optional =
  (fields: Record<string, Check>, extra: Record<string, Check>): Check =>
  (value, path) => {
    const there = Object.entries(extra).filter(([name]) => Object.hasOwn(value as object, name))
    object({ ...fields, ...Object.fromEntries(there) })(value, path)
  }
const address: Check = (value, path) => assert.match(String(value), /^(https?:\/\/[^?#]+|([a-z][a-z0-9+.-]*: )?\(not a web address\))$/, path)

const field: Check = (value, path) => {
  const { masked, type } = value as { masked: unknown; type: string }
  optional(
    {
      name: text,
      label: text,
      type: text,
      length: number,
      masked: flag,
      hidden: flag,
      ...(type === 'checkbox' || type === 'radio' ? { checked: flag } : {}),
      ...(type === 'file' ? { files: list(object({ name: text, size: number })) } : {}),
    },
    { disabled: oneOf(true), byAgent: oneOf(true), gone: oneOf(true), taken: oneOf(true), frame: text, ...(masked === true ? {} : { value: text, ...(type === 'select-multiple' ? { values: list(text) } : {}) }) },
  )(value, path)
}

/** What a question shows, by its kind. */
const SUMMARIES: Record<string, Check> = {
  'profile.delete': object({ name: text, createdAt: time }),
  'profile.rename': object({ from: text, to: text }),
  upload: optional(
    {
      path: (value, path) => assert.ok(typeof value === 'string' && isAbsolute(value), path),
      size: number,
      target: address,
    },
    { page: address },
  ),
  submit: optional(
    {
      target: text,
      method: nullable(oneOf('GET', 'POST', 'DIALOG')),
      submitter: nullable(object({ label: text, name: text, value: text })),
      fields: list(field),
    },
    { moreFields: number, frame: text, cut: oneOf(true), cutTexts: oneOf(true), post: oneOf(true), pressed: object({ role: text, label: text }), near: text },
  ),
}

const approvalFields = {
  requestId: text,
  kind: oneOf(...Object.keys(SUMMARIES)),
  profileId: text,
  profileName: text,
  url: nullable(text),
  expiresAt: time,
  summary: anyObject,
}

const approval =
  (extra: Record<string, Check> = {}, summaries = SUMMARIES): Check =>
  (value, path) => {
    object({ ...extra, ...approvalFields })(value, path)
    const { kind, summary } = value as { kind: string; summary: unknown }
    summaries[kind]?.(summary, `${path}.summary`)
  }

const errorCode = oneOf(...ERROR_CODES)

/** The fields of a settings change that a later one has replaced, each once. */
const replaced: Check = (value, path) => {
  list(oneOf('token', 'port', 'captureDir', 'defaultProfile'))(value, path)
  const names = value as unknown[]
  assert.ok(names.length > 0 && new Set(names).size === names.length, `${path}: ${JSON.stringify(value)}`)
}

const result: Check = (value, path) => {
  anyObject(value, path)
  const fields = Object.keys(value as object)
  if (fields.length === 0) return
  if (fields.includes('profiles')) object({ profiles: list(profile) })(value, path)
  else if (fields.includes('profile')) object({ profile })(value, path)
  else if (fields.includes('closedTabs')) object({ closedTabs: number })(value, path)
  else if (fields.includes('replaced')) object({ replaced })(value, path)
  else object({ version: text, protocol: oneOf(1), dataDir: text })(value, path)
}

const MESSAGES: Record<string, Check> = {
  reply: (value, path) => {
    const { ok } = value as { ok: unknown }
    const outcome: Record<string, Check> =
      ok === true ? { result } : { error: object({ code: errorCode, message: text }) }
    object({ type: text, id: text, ok: flag, ...outcome })(value, path)
  },
  state: object({
    type: text,
    engine: object({ version: text, protocol: oneOf(1) }),
    browser: object({
      status: oneOf(...BROWSER_STATUSES),
      progress: nullable((value, path) => assert.ok(typeof value === 'number' && value >= 0 && value <= 1, path)),
      error: nullable(text),
    }),
    api: object({ listening: flag, port: number, error: nullable(text) }),
    profiles: list(profile),
    attention: list(
      object({ kind: oneOf('challenge'), challenge: oneOf(...CHALLENGE_KINDS), profileId: text, tabId: text, url: address, since: time }),
    ),
    // What a form holds is in no other message than the question.
    approvals: list(approval({}, { ...SUMMARIES, submit: object({}) })),
  }),
  fatal: object({
    type: text,
    code: oneOf(...FATAL_CODES),
    message: text,
  }),
  'approval.request': approval({ type: text }),
  'approval.closed': object({
    type: text,
    requestId: text,
    reason: oneOf(...APPROVAL_CLOSED_REASONS),
  }),
}

export const ENGINE_MESSAGE_TYPES = Object.keys(MESSAGES)

/**
 * The shape of every message the engine sends. The fixtures and all messages that the tests get
 * from a real engine go through this one check, so the two can't drift apart.
 */
export function assertEngineMessage(message: unknown): void {
  const { type } = message as { type: string }
  const check = MESSAGES[type]
  assert.ok(check, `unknown message type ${type}`)
  check(message, type)
}
