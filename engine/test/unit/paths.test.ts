import assert from 'node:assert/strict'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { defaultCaptureDir, defaultDataDir, defaultDownloadsDir } from '../../src/paths.ts'

test('the default data folder follows the platform and on Linux XDG_DATA_HOME', () => {
  const home = '/home/a'
  assert.equal(defaultDataDir('linux', { XDG_DATA_HOME: '/data' }, home), '/data/tabganger')
  for (const env of [{}, { XDG_DATA_HOME: '' }, { XDG_DATA_HOME: 'data' }, { XDG_DATA_HOME: './data' }]) {
    assert.equal(defaultDataDir('linux', env, home), '/home/a/.local/share/tabganger', JSON.stringify(env))
  }
  assert.equal(defaultDataDir('darwin', { XDG_DATA_HOME: '/data' }, '/Users/a'), '/Users/a/Library/Application Support/Tabganger')
})

test('captures and downloads go to folders in the home of the user', () => {
  assert.equal(defaultCaptureDir(), join(homedir(), 'Pictures', 'Tabganger'))
  assert.equal(defaultDownloadsDir(), join(homedir(), 'Downloads'))
})
