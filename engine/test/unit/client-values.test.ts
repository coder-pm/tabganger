// The client can't import from the engine, so some values exist twice. This compares both sides.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DEFAULT_PORT as ENGINE_PORT } from '../../src/args.ts'
import * as client from '../../src/client/defaults.ts'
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
