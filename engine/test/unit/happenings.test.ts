import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import type { Page } from 'patchright'
import { Happenings } from '../../src/happenings.ts'
import { within } from '../../src/time.ts'

test('the wait for the content of a page ends when the tab leaves again', async () => {
  const main = {}
  const content = Promise.withResolvers<void>()
  const page = Object.assign(new EventEmitter(), { mainFrame: () => main, waitForLoadState: () => content.promise })
  const happenings = new Happenings(page as unknown as Page, () => false)
  const waiting = happenings.loaded((work) => work(), 60_000)
  page.emit('request', { isNavigationRequest: () => true, frame: () => main })
  const isOver = await within(waiting, 2_000)
  content.resolve()
  await waiting
  assert.equal(isOver, true)
})
