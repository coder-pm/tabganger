import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ChallengeFacts, ChallengeKind } from '../../src/challenge.ts'
import { CHALLENGE_KINDS, kindOf } from '../../src/challenge.ts'

/** An ordinary long page. */
const PAGE: ChallengeFacts = { url: 'https://example.com/', title: 'Home', textLength: 5_000, phrases: [], scripts: [], elements: [], frames: [] }
const SHORT = { textLength: 599 }

const frame = (src: string, size = 300, isVisible = true): Partial<ChallengeFacts> => ({ frames: [{ src, width: size, height: size, isVisible }] })
const script = (path: string): Partial<ChallengeFacts> => ({ scripts: ['https://example.com/app.js', `https://example.com${path}`] })
const element = (id: string, isVisible = true): Partial<ChallengeFacts> => ({ elements: [{ id, isVisible }] })

const TURNSTILE = 'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/g/turnstile/if/ov2/av0/rcv'
const GRID = 'https://www.google.com/recaptcha/api2/bframe?hl=en&k=key'
const HCAPTCHA = 'https://newassets.hcaptcha.com/captcha/v1/abc/static/hcaptcha.html#frame='

const FOUND: Array<[string, ChallengeKind, Partial<ChallengeFacts>]> = [
  ['the title with three dots', 'cloudflare', { title: 'Just a moment...' }],
  ['the title with an ellipsis and in capitals', 'cloudflare', { title: ' JUST A MOMENT… ' }],
  ['the challenge script', 'cloudflare', script('/cdn-cgi/challenge-platform/h/g/orchestrate/chl_page/v1?ray=1')],
  ['the challenge form', 'cloudflare', element('challenge-form', false)],
  ['the running check', 'cloudflare', element('cf-challenge-running')],
  ['the text of the check', 'cloudflare', element('challenge-error-text')],
  ['a Turnstile on a short page', 'cloudflare', { ...SHORT, ...frame(TURNSTILE, 65) }],
  ['the picture grid', 'recaptcha', frame(GRID)],
  ['the picture grid of the enterprise version', 'recaptcha', frame('https://www.recaptcha.net/recaptcha/enterprise/bframe?k=key', 100)],
  ['the hCaptcha task', 'hcaptcha', frame(`${HCAPTCHA}challenge&id=1`)],
  ['a DataDome frame', 'datadome', frame('https://geo.captcha-delivery.com/captcha/?cid=1', 50)],
  ['the box of PerimeterX', 'perimeterx', element('px-captcha')],
  ['the page of Google', 'google_sorry', { url: 'https://www.google.com/sorry/index?continue=x' }],
  ['the page of Google in a country', 'google_sorry', { url: 'https://google.co.uk/sorry/index' }],
  ['the page of Google in Poland', 'google_sorry', { url: 'https://www.google.pl/sorry/index' }],
  ['a page that says blocked', 'blocked', { ...SHORT, phrases: ['blocked by network security'] }],
  ['a page that says verify you are human', 'generic', { ...SHORT, phrases: ['verify you are human'] }],
  ['a page that says verify that you are human', 'generic', { ...SHORT, phrases: ['verify that you are human'] }],
  ['a page that asks for a robot', 'generic', { ...SHORT, phrases: ['are you a robot'] }],
]

for (const [what, kind, facts] of FOUND) {
  test(`a challenge: ${what}`, () => assert.equal(kindOf({ ...PAGE, ...facts }), kind))
}

test('there is a case for every kind', () => {
  assert.deepEqual([...new Set(FOUND.map(([, kind]) => kind))].sort(), CHALLENGE_KINDS.toSorted())
})

test('the first sign in the order of the kinds counts', () => {
  const both = { ...SHORT, ...frame(GRID), phrases: ['are you a robot'] }
  assert.equal(kindOf({ ...PAGE, ...both }), 'recaptcha')
  assert.equal(kindOf({ ...PAGE, ...both, title: 'Just a moment...' }), 'cloudflare')
})

for (const [what, facts] of [
  ['an ordinary page', {}],
  ['a title that goes on', { title: 'Just a moment... in history' }],
  ['the reCAPTCHA badge', frame('https://www.google.com/recaptcha/api2/anchor?size=invisible')],
  ['the reCAPTCHA check box', { ...SHORT, ...frame('https://www.google.com/recaptcha/api2/anchor?k=key') }],
  ['a picture grid that is not open', frame(GRID, 300, false)],
  ['a picture grid that is small', frame(GRID, 99)],
  ['the hCaptcha check box', frame(`${HCAPTCHA}checkbox&id=1`)],
  ['an hCaptcha task that is not open', frame(`${HCAPTCHA}challenge&id=1`, 300, false)],
  ['a host that only ends like hCaptcha', frame('https://nothcaptcha.com/#frame=challenge')],
  ['a host that only ends like DataDome', frame('https://not-captcha-delivery.com/')],
  ['a Turnstile in a long page', frame(TURNSTILE)],
  ['a Turnstile that is not shown', { ...SHORT, ...frame(TURNSTILE, 300, false) }],
  ['the script that Cloudflare puts on ordinary pages', { ...SHORT, ...script('/cdn-cgi/challenge-platform/scripts/jsd/main.js') }],
  ['a long article that asks for a robot', { phrases: ['are you a robot'], textLength: 600 }],
  ['a long article about network security', { phrases: ['blocked by network security'], textLength: 600 }],
  ['a hidden box of PerimeterX', element('px-captcha', false)],
  ['another site with "google" in its host', { url: 'https://google.example.com/sorry/' }],
  ['a host that starts like Google', { url: 'https://www.google.com.example.com/sorry/' }],
  ['another part of Google', { url: 'https://www.google.com/search?q=/sorry/' }],
  ['a page of the browser', { url: 'chrome-error://chromewebdata/' }],
] satisfies Array<[string, Partial<ChallengeFacts>]>) {
  test(`no challenge: ${what}`, () => assert.equal(kindOf({ ...PAGE, ...facts }), null))
}
