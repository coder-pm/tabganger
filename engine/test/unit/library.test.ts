import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { test } from 'node:test'
import { tempDir } from '../helpers/cleanup.ts'
import { BROWSERS_DIR } from '../helpers/environment.ts'

const SCRIPT = `
  const { loadLibrary } = await import(process.argv[1])
  console.log((await loadLibrary()).chromium.executablePath())`

test('a test that loads the browser library before any engine finds the browser of the tests', (t) => {
  // The library has a folder of its own below these. Here it is empty.
  const empty = tempDir(t)
  const helper = new URL('../helpers/library.ts', import.meta.url).href
  const path = execFileSync(process.execPath, ['--input-type=module', '--eval', SCRIPT, helper], {
    encoding: 'utf8',
    env: { ...process.env, HOME: empty, XDG_CACHE_HOME: empty, PLAYWRIGHT_BROWSERS_PATH: undefined },
  })
  assert.ok(path.startsWith(BROWSERS_DIR), path)
})
