import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import type { StateMessage } from '../../src/protocol.ts'
import {
  BROWSER_STATUSES,
  encodeMessage,
  ERROR_CODES,
  FATAL_CODES,
  LineReader,
  parseCommand,
  PROFILE_STATUSES,
} from '../../src/protocol.ts'
import { assertEngineMessage, ENGINE_MESSAGE_TYPES } from '../helpers/message-shapes.ts'

const FIXTURES = join(import.meta.dirname, '../fixtures/protocol')
const COMMANDS = [
  'configure',
  'profiles.list',
  'profiles.create',
  'profiles.rename',
  'profiles.update',
  'profiles.delete',
  'profile.open',
  'profile.close',
  'browser.install',
  'settings.update',
  'approval.resolve',
  'shutdown',
]

function fixtures(direction: string): Array<{ name: string; message: Record<string, unknown> }> {
  const folder = join(FIXTURES, direction)
  return readdirSync(folder).map((name) => ({
    name,
    message: JSON.parse(readFileSync(join(folder, name), 'utf8')) as Record<string, unknown>,
  }))
}

function read(chunks: Array<string | Buffer>, limit?: number): { lines: string[]; tooLong: number } {
  const lines: string[] = []
  let tooLong = 0
  const reader = new LineReader((line) => lines.push(line), () => tooLong++, limit)
  for (const chunk of chunks) reader.push(Buffer.from(chunk))
  return { lines, tooLong }
}

test('there is a fixture for every message type', () => {
  const types = (direction: string) => [...new Set(fixtures(direction).map(({ message }) => message.type))].sort()
  assert.deepEqual(types('app-to-engine'), COMMANDS.sort())
  assert.deepEqual(types('engine-to-app'), ENGINE_MESSAGE_TYPES.sort())
})

test('the fixtures show every status, every error code and every fatal code', () => {
  const messages = fixtures('engine-to-app').map(({ message }) => message)
  const states = messages.filter((message) => message.type === 'state') as unknown as StateMessage[]
  const codes = (type: string) => messages.filter((message) => message.type === type)
  const shown = (values: unknown[]) => [...new Set(values)].filter((value) => value !== undefined).sort()
  assert.deepEqual(shown(states.map(({ browser }) => browser.status)), BROWSER_STATUSES.toSorted())
  assert.deepEqual(
    shown(states.flatMap(({ profiles }) => profiles.map(({ status }) => status))),
    PROFILE_STATUSES.toSorted(),
  )
  assert.deepEqual(
    shown(codes('reply').map(({ error }) => (error as { code: string } | undefined)?.code)),
    ERROR_CODES.toSorted(),
  )
  assert.deepEqual(shown(codes('fatal').map(({ code }) => code)), FATAL_CODES.toSorted())
})

for (const { name, message } of fixtures('app-to-engine')) {
  test(`the engine accepts app-to-engine/${name} with every field`, () => {
    assert.deepEqual(parseCommand(JSON.stringify(message)), { kind: 'command', command: message })
  })
}

for (const { name, message } of fixtures('engine-to-app')) {
  test(`engine-to-app/${name} has the shape the engine sends`, () => assertEngineMessage(message))
}

test('lines are put together from chunks', () => {
  assert.deepEqual(read(['{"a"', ':1}\n{"b":2}\n{"c"', ':3}\n']).lines, ['{"a":1}', '{"b":2}', '{"c":3}'])
})

test('a character split across two chunks stays whole', () => {
  const bytes = Buffer.from('Café\n')
  assert.deepEqual(read([bytes.subarray(0, 4), bytes.subarray(4)]).lines, ['Café'])
})

test('half a line at the end is dropped', () => {
  assert.deepEqual(read(['one\ntwo']).lines, ['one'])
})

test('a line over the limit is reported once and the next line is read', () => {
  assert.deepEqual(read(['x'.repeat(6), 'x'.repeat(20), 'x\nnext\n'], 10), { lines: ['next'], tooLong: 1 })
  assert.deepEqual(read(['x'.repeat(10) + '\n'], 10), { lines: ['x'.repeat(10)], tooLong: 0 })
})

test('a written message is one line that ends in a line break', () => {
  const text = encodeMessage({ type: 'fatal', code: 'data_dir_in_use', message: 'one\ntwo' })
  assert.equal(text.indexOf('\n'), text.length - 1)
})

test('a line without a string id gets no answer', () => {
  for (const line of ['{"type":', '', '1', 'null', '[]', '{"type":"shutdown"}', '{"type":"shutdown","id":7}']) {
    assert.deepEqual(parseCommand(line), { kind: 'unanswerable' }, line)
  }
})

const invalid: Array<[string, Record<string, unknown>, string]> = [
  ['an unknown type', { type: 'profiles.explode' }, 'unknown_command'],
  ['a type that every object has', { type: 'constructor' }, 'unknown_command'],
  ['no type', {}, 'bad_request'],
  ['a missing field', { type: 'profile.open' }, 'bad_request'],
  ['a wrong field', { type: 'profiles.update', profileId: 'p', askBeforeSubmit: 'yes' }, 'bad_request'],
  ['another wrong field', { type: 'profiles.update', profileId: 'p', askBeforeSubmit: true, headless: 'yes' }, 'bad_request'],
  ['a kind of browser that does not exist', { type: 'profiles.create', name: 'work', browser: 'firefox' }, 'bad_request'],
  ['a kind of browser that is null', { type: 'profiles.create', name: 'work', browser: null }, 'bad_request'],
  ['no setting to change but a kind of browser', { type: 'profiles.update', profileId: 'p', browser: 'chrome' }, 'bad_request'],
  ['no setting to change', { type: 'profiles.update', profileId: 'p' }, 'bad_request'],
  ['a port out of range', { type: 'settings.update', port: 70000 }, 'bad_request'],
  ['a relative path', { type: 'settings.update', captureDir: 'captures' }, 'bad_request'],
]
for (const [what, message, expected] of invalid) {
  test(`a command with ${what} is answered with ${expected}`, () => {
    const parsed = parseCommand(JSON.stringify({ id: '1', ...message }))
    assert.equal(parsed.kind === 'invalid' && parsed.code, expected)
    assert.equal(parsed.kind === 'invalid' && parsed.id, '1')
  })
}

test('an update takes each setting alone and both together', () => {
  for (const settings of [{ askBeforeSubmit: false }, { headless: true }, { askBeforeSubmit: true, headless: false }]) {
    const command = { type: 'profiles.update', id: '1', profileId: 'p', ...settings }
    assert.deepEqual(parseCommand(JSON.stringify(command)), { kind: 'command', command })
  }
})

test('a new profile takes each kind of browser and an update takes none', () => {
  for (const kind of [{}, { browser: 'own' }, { browser: 'chrome' }]) {
    const command = { type: 'profiles.create', id: '1', name: 'work', ...kind }
    assert.deepEqual(parseCommand(JSON.stringify(command)), { kind: 'command', command })
  }
  const update = { type: 'profiles.update', id: '1', profileId: 'p', headless: true }
  assert.deepEqual(parseCommand(JSON.stringify({ ...update, browser: 'chrome' })), { kind: 'command', command: update })
})

test('a short token is refused and not repeated in the answer', () => {
  const short = 'short-token-with-31-characters-'
  assert.equal(short.length, 31)
  for (const type of ['configure', 'settings.update']) {
    const parsed = parseCommand(JSON.stringify({ type, id: '1', protocol: 1, port: 7717, token: short }))
    assert.equal(parsed.kind === 'invalid' && parsed.code, 'bad_request')
    assert.ok(!JSON.stringify(parsed).includes(short))
  }
})

test('another protocol version is told apart before any other field is checked', () => {
  for (const protocol of [2, 0, '1', '2', null, {}]) {
    const parsed = parseCommand(JSON.stringify({ type: 'configure', id: '1', protocol }))
    assert.deepEqual(parsed, { kind: 'other_protocol', id: '1', type: 'configure' })
  }
  const parsed = parseCommand('{"type":"configure","id":"1"}')
  assert.equal(parsed.kind === 'invalid' && parsed.code, 'bad_request')
})
