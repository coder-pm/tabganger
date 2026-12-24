import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseWebUrl, sentToSignIn } from '../../src/urls.ts'

test('web addresses pass in the form the browser gets', () => {
  assert.equal(parseWebUrl('https://example.com'), 'https://example.com/')
  assert.equal(parseWebUrl('HTTP://EXAMPLE.com/a b?q=1#x'), 'http://example.com/a%20b?q=1#x')
  assert.equal(parseWebUrl(`http://example.com/${'x'.repeat(8_000 - 19)}`).length, 8_000)
})

for (const [what, url] of [
  ['a local file', 'file:///etc/passwd'],
  ['a local file in other letters', ' FILE:///etc/passwd'],
  ['a script', 'javascript:alert(1)'],
  ['a script with a line break', 'java\nscript:alert(1)'],
  ['a browser page', 'chrome://settings'],
  ['a page source', 'view-source:https://example.com'],
  ['data', 'data:text/html,secret-marker'],
  ['a blob', 'blob:https://example.com/x'],
  ['an empty tab', 'about:blank'],
  ['ftp', 'ftp://example.com/'],
  ['a user name', 'https://secret-marker@example.com/'],
  ['a password', 'https://:secret-marker@example.com/'],
  ['no scheme', 'example.com/secret-marker'],
  ['nothing', ''],
  ['8,001 characters', `http://example.com/${'x'.repeat(8_001 - 19)}`],
] as const) {
  test(`refused as a URL: ${what}`, () => {
    assert.throws(
      () => parseWebUrl(url),
      (error: Error & { code: string }) => error.code === 'bad_request' && !error.message.includes('secret-marker'),
    )
  })
}

const site = 'https://example.com'
for (const [requested, final] of [
  [`${site}/inbox`, `${site}/login`],
  [`${site}/inbox`, `${site}/login/`],
  [`${site}/inbox`, `${site}/en/Login?next=/inbox`],
  [`${site}/inbox`, `${site}/users/sign_in`],
  [`${site}/inbox`, `${site}/log-in/start`],
  [`${site}/inbox`, 'https://accounts.example.com/start'],
  [`${site}/inbox`, 'https://login.example.org/'],
  [`${site}/inbox`, 'https://www.example.com/sso'],
  ['https://accounts.example.com/settings', 'https://accounts.example.com/signin'],
  // A sign-in word in the middle of the requested path does not make it a sign-in page.
  [`${site}/auth/settings`, `${site}/login`],
  [`${site}/auth/settings`, `${site}/signin?next=/auth/settings`],
  [`${site}/sso/start`, `${site}/login`],
] as const) {
  test(`a sign-in page: ${requested} to ${final}`, () => assert.equal(sentToSignIn(requested, final), true))
}

for (const [requested, final] of [
  [`${site}/inbox`, `${site}/inbox`],
  [`${site}/inbox`, `${site}/authors`],
  [`${site}/inbox`, `${site}/lessons`],
  [`${site}/inbox`, `${site}/login-help`],
  [`${site}/inbox`, `${site}/news?from=/login`],
  [`${site}/inbox`, 'https://mylogin.example.com/'],
  // Only the scheme, "www." or a last slash is different.
  ['http://example.com/auth', 'https://www.example.com/auth/'],
  ['https://www.example.com/login', 'https://example.com/login'],
  // A visit to the sign-in page itself.
  [`${site}/login`, `${site}/login?next=/`],
  [`${site}/login`, `${site}/en/login`],
  [`${site}/en/Login/`, `${site}/sso/start`],
  [`${site}/login`, 'https://accounts.example.com/start'],
  ['https://accounts.example.com/', 'https://accounts.example.com/start'],
  [`${site}/inbox`, 'chrome-error://chromewebdata/'],
] as const) {
  test(`not a sign-in page: ${requested} to ${final}`, () => assert.equal(sentToSignIn(requested, final), false))
}
