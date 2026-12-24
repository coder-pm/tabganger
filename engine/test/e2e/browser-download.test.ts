import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'
import { PatchrightDriver } from '../../src/browser/patchright.ts'
import { tempDir } from '../helpers/cleanup.ts'
import { TestEngine } from '../helpers/in-process.ts'
import { processesWith, waitFor } from '../helpers/wait.ts'

const skip =
  process.env.TABGANGER_TEST_DOWNLOAD === '1' ? false : 'downloads a browser, set TABGANGER_TEST_DOWNLOAD=1 to run it'

test('the browser download can be stopped, then runs to the end and the browser opens', { skip, timeout: 600_000 }, async (t) => {
  const dataDir = tempDir(t)
  // One browsers folder per process, so both engines share it.
  const driver = new PatchrightDriver({ browsersDir: join(dataDir, 'browsers'), tmpDir: join(dataDir, 'tmp') })

  const first = await new TestEngine(t, driver, dataDir).start()
  assert.equal(first.state.browser.status, 'missing')
  await first.ok({ type: 'browser.install' })
  await waitFor('some progress', () => (first.state.browser.progress ?? 0) > 0, 120_000)
  assert.equal(processesWith('oopBrowserDownload').length, 1)
  assert.equal(await first.engine.stop(), true)
  assert.deepEqual(processesWith('oopBrowserDownload'), [])

  const engine = await new TestEngine(t, driver, dataDir).start()
  assert.equal(engine.state.browser.status, 'missing')
  await engine.ok({ type: 'browser.install' })
  await waitFor('the download', () => engine.state.browser.status !== 'installing', 500_000)
  const progress = engine.states.flatMap(({ browser }) => browser.progress ?? [])
  t.diagnostic(`progress: ${progress.join(' ')}, then ${engine.state.browser.status}`)
  assert.equal(engine.state.browser.status, 'ready')
  assert.deepEqual(progress, progress.toSorted((a, b) => a - b))
  assert.equal(progress.at(-1), 1)

  await engine.ok({ type: 'profile.open', profileId: await engine.create('work') })
})
