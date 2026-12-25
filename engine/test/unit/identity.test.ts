import assert from 'node:assert/strict'
import { test } from 'node:test'
import { windowIdentity } from '../../src/browser/identity.ts'

const WINDOW = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/161.0.0.0 Safari/537.36'
const HEADLESS = WINDOW.replace('Chrome/', 'HeadlessChrome/')
const same = {
  brands: [{ brand: 'Chromium', version: '161' }],
  fullVersionList: [{ brand: 'Chromium', version: '161.0.8219.4' }],
  platform: 'Linux',
  // Empty on Linux.
  platformVersion: '',
  architecture: 'arm',
  model: '',
  mobile: false,
  bitness: '64',
  wow64: false,
  formFactors: ['Desktop'],
}
const hints = { ...same, uaFullVersion: '161.0.8219.4' }

test('the identity is what the browser says with the name it has in a window', () => {
  const identity = { userAgent: WINDOW, userAgentMetadata: { ...same, fullVersion: '161.0.8219.4' } }
  assert.deepEqual(windowIdentity(HEADLESS, hints), identity)
  assert.deepEqual(windowIdentity(WINDOW, hints), identity)
})

test('there is no identity when the browser did not say everything', () => {
  assert.equal(windowIdentity(HEADLESS, null), null)
  for (const userAgent of [null, undefined, '', 1]) assert.equal(windowIdentity(userAgent, hints), null)
  for (const name of Object.keys(hints)) {
    for (const wrong of [undefined, null, 1, [1], [{ brand: 'Chromium' }]]) assert.equal(windowIdentity(HEADLESS, { ...hints, [name]: wrong }), null, `${name}: ${JSON.stringify(wrong)}`)
  }
})
