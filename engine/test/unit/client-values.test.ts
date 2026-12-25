// The client can't import from the engine, so some values exist twice. This compares both sides.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as z from 'zod'
import { actionSchema } from '../../src/api/action-schema.ts'
import { DEFAULT_PORT as ENGINE_PORT } from '../../src/args.ts'
import { ACTION } from '../../src/client/action-schema.ts'
import * as client from '../../src/client/defaults.ts'
import { DEFAULT_LIMITS } from '../../src/limits.ts'
import { dataPaths, defaultDataDir } from '../../src/paths.ts'
import { MIN_TOKEN_LENGTH as ENGINE_LENGTH } from '../../src/protocol.ts'

test('the client and the engine have the same port and the same least length of a token', () => {
  assert.deepEqual([client.DEFAULT_PORT, client.MIN_TOKEN_LENGTH], [ENGINE_PORT, ENGINE_LENGTH])
})

test('the client looks for the token where the engine keeps it', () => {
  for (const platform of ['linux', 'darwin', 'freebsd'] as const) {
    for (const env of [{}, { XDG_DATA_HOME: '' }, { XDG_DATA_HOME: 'data' }, { XDG_DATA_HOME: '/data' }]) {
      const folder = defaultDataDir(platform, env, '/home/a')
      assert.equal(client.defaultDataDir(platform, env, '/home/a'), folder)
      assert.equal(client.tokenFileIn(folder), dataPaths(folder).tokenFile)
    }
  }
  assert.equal(client.defaultDataDir(), defaultDataDir())
})

interface Schema {
  oneOf: Array<{ properties: Record<string, Record<string, unknown>>; required: string[]; additionalProperties: unknown }>
}

/** The fields of each action with their limits, without what only one side writes down. */
function fieldsOf(schema: unknown): Record<string, unknown> {
  return Object.fromEntries(
    (schema as Schema).oneOf.map(({ properties: { type, ...properties }, required, additionalProperties }) => {
      const fields = Object.entries(properties).map(([name, { description, ...limits }]) => {
        assert.ok(description === undefined || typeof description === 'string')
        // An enum of texts needs no type.
        if (limits.enum) delete limits.type
        return [name, limits]
      })
      return [String(type?.const), { fields: Object.fromEntries(fields) as unknown, required: [...required].sort(), additionalProperties }]
    }),
  )
}

test('the tool act takes the actions of the engine except an upload', () => {
  const { upload, ...actions } = fieldsOf(actionSchema(DEFAULT_LIMITS))
  assert.ok(upload)
  assert.deepEqual(Object.keys(actions), ['click', 'type', 'select', 'scroll', 'press', 'wait'])
  assert.deepEqual(fieldsOf(z.toJSONSchema(ACTION)), actions)
})
