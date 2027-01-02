import assert from 'node:assert/strict'
import { test } from 'node:test'
import { onCleanup, tempDir } from '../helpers/cleanup.ts'
import { SANDBOX } from '../helpers/environment.ts'
import { loadLibrary } from '../helpers/library.ts'
import { waitFor } from '../helpers/wait.ts'
import { given, startSite } from '../site/server.ts'

// This file has one test, because the engine changes the library for the whole process. Here it has to be as it is.
test('the browser library alone still loses a document that comes without a navigation', async (t) => {
  // When this test turns red, the library or the browser has repaired the fault. Then `replaced-documents.ts` can go.
  const site = await startSite()
  onCleanup(t, () => site.close())
  const { chromium } = await loadLibrary()
  const context = await chromium.launchPersistentContext(tempDir(t), { headless: false, chromiumSandbox: SANDBOX })
  onCleanup(t, () => context.close())
  const page = context.pages()[0] ?? (await context.newPage())
  await page.goto(site.url + given(`<iframe src="${given('<p>Old</p>')}"></iframe>`))
  const frame = page.frames()[1]
  assert.ok(frame)
  assert.equal(await frame.evaluate('document.body.textContent'), 'Old')
  // The page itself is still well and sees the new document.
  await page.evaluate(`document.querySelector('iframe').src = 'javascript:"<p>N" + "ew</p>"'`)
  await waitFor('the new document', () => page.evaluate(`document.querySelector('iframe').contentDocument.body?.textContent === 'New'`), 5_000)
  await assert.rejects(frame.evaluate('document.body.textContent'), /Execution context was destroyed/)
})
