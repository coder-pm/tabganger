import assert from 'node:assert/strict'
import { test } from 'node:test'
import { defaultDataDir } from '../../src/paths.ts'

test('the default data folder follows the platform and on Linux XDG_DATA_HOME', () => {
  const home = '/home/a'
  assert.equal(defaultDataDir('linux', { XDG_DATA_HOME: '/data' }, home), '/data/tabganger')
  for (const env of [{}, { XDG_DATA_HOME: '' }, { XDG_DATA_HOME: 'data' }, { XDG_DATA_HOME: './data' }]) {
    assert.equal(defaultDataDir('linux', env, home), '/home/a/.local/share/tabganger', JSON.stringify(env))
  }
  assert.equal(defaultDataDir('darwin', { XDG_DATA_HOME: '/data' }, '/Users/a'), '/Users/a/Library/Application Support/Tabganger')
})
