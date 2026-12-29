import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cutAddress, loggedAddress, parseWebUrl, registeredName, sentToSignIn, shownAddress, siteOf } from '../../src/urls.ts'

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
  [`${site}/inbox`, `${site}/sign-in`],
  [`${site}/inbox`, `${site}/auth`],
  [`${site}/inbox`, `${site}/authenticate`],
  [`${site}/inbox`, 'https://signin.example.com/start'],
  [`${site}/inbox`, 'https://auth.example.com/start'],
  [`${site}/inbox`, 'https://sso.example.com/start'],
  ['https://accounts.example.com/settings', 'https://accounts.example.com/signin'],
  // A sign-in word in the middle of the requested path does not make it a sign-in page.
  [`${site}/auth/settings`, `${site}/login`],
  [`${site}/auth/settings`, `${site}/signin?next=/auth/settings`],
  [`${site}/sso/start`, `${site}/login`],
  [`${site}/auth/settings`, `${site}/auth/login`],
  [`${site}/account`, `${site}/auth/account`],
  [`${site}/account`, `${site}/users/log_in`],
  // The word is at another place.
  [`${site}/app/auth/x`, `${site}/auth/x`],
  // The same word at the same place, but the path ends in one now.
  [`${site}/auth/settings`, `${site}/auth`],
  [`${site}/auth/settings`, `${site}/auth/?next=%2Fauth%2Fsettings`],
  [`${site}/login/history`, `${site}/login?next=/login/history`],
  [`${site}/auth/sso/x`, `${site}/auth/sso`],
  // The same word at the same place on another host.
  [`${site}/auth/settings`, 'https://id.example.org/auth/start'],
  [`${site}/sso/apps`, 'https://id.example.org/sso/saml2?SAMLRequest=x'],
  // The same path on a host for signing in, on another site and one part shorter.
  [`${site}/auth/a`, 'https://auth.example.com/auth/a'],
  ['https://docs.example.com/v1/auth/a', 'https://docs.example.net/v1/auth/a'],
  [`${site}/wiki/sso/overview`, `${site}/wiki/sso`],
  [`${site}/`, `${site}/login`],
  // The folder of the index file on another site and a file whose name only starts like one.
  [`${site}/auth/index.html`, 'https://example.org/auth/'],
  [`${site}/auth/index-old`, `${site}/auth`],
  // The same path on another site whose name has the same ending.
  ['https://a.co.uk/auth/x', 'https://b.co.uk/auth/x'],
  // The same path on a host that signs people in.
  ['https://app.example.com/auth/settings', 'https://id.example.com/auth/settings'],
  ['https://app.example.com/auth/settings', 'https://idp.example.com/auth/settings'],
  ['https://app.example.com/auth/settings', 'https://identity.example.com/auth/settings'],
  ['https://app.example.com/auth/a', 'https://login2.example.com/auth/a'],
  ['https://app.example.com/auth/a', 'https://www.login.example.com/auth/a'],
  // The same path or the folder of the index file, with a new query.
  [`${site}/docs/auth/intro`, 'https://docs.example.com/docs/auth/intro?returnTo=x'],
  [`${site}/auth/index.php?page=admin`, `${site}/auth/?action=login`],
  // The same path with a new field in its query and with one field more than once.
  [`${site}/docs/auth/intro?a=1`, 'https://docs.example.com/docs/auth/intro?a=1&next=x'],
  [`${site}/docs/auth/intro?a=1`, 'https://docs.example.com/docs/auth/intro?a=1&a=1'],
  [`${site}/docs/auth/intro?a=1`, 'https://docs.example.com/docs/auth/intro?a=2'],
  // The same path on a host whose name only ends like the one that was reached.
  ['https://xid.example.com/auth/x', 'https://id.example.com/auth/x'],
  // Each name of a host that signs people in, on another path.
  ...['accounts', 'login', 'login2', 'login22', 'signin', 'auth', 'auth0', 'sso', 'idp', 'www.login', 'www.idp'].map(
    (name) => ['https://app.example.com/inbox', `https://${name}.example.com/start`] as const,
  ),
  // Each name of such a host on the same path, where "id." and "account." count too.
  ...['accounts', 'account', 'login', 'login22', 'signin', 'auth', 'auth0', 'sso', 'id', 'idp', 'identity', 'www.account', 'www.id'].map(
    (name) => ['https://app.example.com/auth/a', `https://${name}.example.com/auth/a`] as const,
  ),
  // A host that is all name, reached from another site.
  ['http://wiki.lan/', 'http://auth.lan/?rd=http%3A%2F%2Fwiki.lan%2F'],
  ['http://wiki.lan/', 'http://auth.lan./start'],
  ['https://wiki.local/', 'https://sso.local/if/flow/default-authentication-flow/?next=%2F'],
  ['http://localhost:3000/dashboard', 'http://auth.localhost:4000/?next=%2Fdashboard'],
  ['http://intranet/inbox', 'http://sso.intranet/start'],
  [`${site}/inbox`, 'https://login.com/home'],
  [`${site}/inbox`, 'https://login.gov/start'],
  ['https://example.co.uk/inbox', 'https://login.co.uk/start'],
  ['https://sho.rt/abc', 'https://login.gov/start'],
  // A visit that began on a host below the one that was reached.
  ['https://docs.login.co.uk/', 'https://login.co.uk/home'],
  ['https://docs.login.com/', 'https://login.com/home'],
  ['https://m.login.example.com/a', 'https://login.example.com/b'],
  ['https://app.login.example.com/inbox', 'https://login.example.com/start'],
  ['https://acme.sso.example.com/a', 'https://sso.example.com/x'],
  ['https://acme.idp.example.com/a', 'https://idp.example.com/x'],
  ['http://app.auth.lan/a', 'http://auth.lan/x'],
  // A visit that began on a host whose name does not switch the rule off.
  ['https://identity.example.com/profile', 'https://login.example.com/start'],
  ['https://idp.example.com/admin', 'https://login.example.org/common/authorize'],
  ['https://auth0.example.com/apps', 'https://login.example.com/start'],
  ['https://login2.example.com/apps', 'https://accounts.example.com/start'],
  ['https://www.login.example.com/apps', 'https://accounts.example.com/start'],
  ['https://id.example.com/profile', 'https://login.example.com/start'],
  ['https://xlogin.example.com/a', 'https://login.example.com/b'],
  // A last dot, a part between the name and the site and a number behind "www.".
  [`${site}/inbox`, 'https://login.example.com./start'],
  [`${site}/inbox`, 'https://login.eu.example.com/start'],
  [`${site}/inbox`, 'https://idp.eu.example.com/start'],
  [`${site}/inbox`, 'https://idp.example.com/start'],
  [`${site}/inbox`, 'https://www.login2.example.com/start'],
  // A number behind the name and "www." in front of it.
  [`${site}/inbox`, 'https://login2.example.com/start'],
  [`${site}/inbox`, 'https://auth0.example.com/start'],
  [`${site}/inbox`, 'https://www.accounts.example.com/start'],
  [`${site}/inbox`, 'https://www.signin.example.com/start'],
  [`${site}/inbox`, 'https://www.sso.example.com/start'],
  [`${site}/inbox`, 'https://www.auth.example.com/start'],
  // The same path on a host that signs people in, from a host below it.
  ['https://app.login.example.com/', 'https://login.example.com/'],
  ['https://app.login.example.com/inbox', 'https://login.example.com/inbox'],
  ['https://app.accounts.example.com/a?x=1', 'https://www.accounts.example.com/a'],
  // Also for a site that is itself named like such a host, under an ending of two parts that the engine does not know.
  ['https://docs.login.gv.at/a', 'https://login.gv.at/a'],
  // Two letters of a country behind a part such as "co" are an ending, and the name of the site has three parts.
  [`${site}/inbox`, 'https://sso.go.th/start'],
  ['https://shop.co.il/inbox', 'https://login2.shop.co.il/start'],
  ['https://shop.co.il/inbox', 'https://idp.shop.co.il/start'],
  ['https://a.co.il/auth/a', 'https://b.co.il/auth/a'],
  // Another part before the two letters or three letters behind it are no such ending.
  [`${site}/inbox`, 'https://auth0.xy.de/start'],
  [`${site}/inbox`, 'https://auth0.www.de/start'],
  [`${site}/inbox`, 'https://auth0.co.com/start'],
  // A last dot does not count as a part of the host.
  [`${site}/inbox`, 'https://login2.example.com./start'],
  [`${site}/inbox`, 'https://login2.shop.co.il./start'],
  // The host of an address that is not on the web keeps its capital letters.
  [`${site}/inbox`, 'other://login2.shop.CO.IL/start'],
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
  ['http://example.com/auth/settings', 'https://www.example.com/auth/settings/'],
  ['https://www.example.com/login', 'https://example.com/login'],
  // The sign-in word was asked for at the same place.
  [`${site}/auth/settings?tab=1`, `${site}/auth/settings`],
  [`${site}/auth/settings`, `${site}/auth/settings#top`],
  [`${site}/sso/apps`, `${site}/sso/apps/list`],
  [`${site}/Auth/settings?tab=1`, `${site}/auth/settings`],
  [`${site}/auth/a`, `${site}/auth/b`],
  ['https://www.example.com/auth/settings', `${site}/auth/settings/profile`],
  // The same path under another host name of the site.
  ['https://m.example.com/auth/x', `${site}/auth/x`],
  [`${site}/docs/auth/intro`, 'https://docs.example.com/docs/auth/intro'],
  ['http://example.com:8080/auth/x', 'https://example.com:8443/auth/x'],
  ['https://m.example.com/Docs/Auth/x', `${site}/docs/auth/x`],
  [`${site}/docs/auth/intro?a=1`, 'https://docs.example.com/docs/auth/intro?a=1'],
  [`${site}/docs/auth/intro?a=1`, 'https://docs.example.com/docs/auth/intro'],
  // A folder in place of its index file.
  [`${site}/docs/auth/index.html`, `${site}/docs/auth`],
  [`${site}/docs/auth/index`, `${site}/docs/auth/`],
  [`${site}/docs/auth/INDEX.PHP`, `${site}/docs/auth/`],
  // A visit to the sign-in page itself.
  [`${site}/login`, `${site}/login?next=/`],
  [`${site}/login`, `${site}/en/login`],
  [`${site}/en/Login/`, `${site}/sso/start`],
  [`${site}/login`, 'https://accounts.example.com/start'],
  ['https://accounts.example.com/', 'https://accounts.example.com/start'],
  [`${site}/inbox`, 'chrome-error://chromewebdata/'],
  // The same path with fewer fields in its query, in another order or written in another way.
  ...[site, 'https://docs.example.com'].flatMap((host) =>
    [
      ['?a=1&b=2', '?b=2&a=1'],
      ['?a=1&utm_source=x', '?a=1'],
      ['?a=1&b=2', '?b=2'],
      ['?a=1', '?a=1&'],
      ['?q=%2f', '?q=%2F'],
      ['?q=a+b', '?q=a%20b'],
    ].map(([asked, reached]) => [`${site}/docs/auth/intro${asked}`, `${host}/docs/auth/intro${reached}`] as const),
  ),
  [`${site}/docs/auth/index.html?a=1&utm=2`, `${site}/docs/auth/?a=1`],
  // The same host for signing in on another port.
  ['http://id.example.com:8080/auth/x', 'https://id.example.com/auth/x'],
  ['http://login2.example.com:8080/auth/x', 'https://login2.example.com/auth/x'],
  ['http://login.example.com:8080/docs/auth/x', 'https://login.example.com/docs/auth/x'],
  // A site whose own name begins like a host that signs people in.
  ['https://m.id.com/auth/x', 'https://id.com/auth/x'],
  ['https://m.auth0.com/docs/auth/x', 'https://auth0.com/docs/auth/x'],
  ['https://docs.id.me/auth/x', 'https://id.me/auth/x'],
  ['https://m.account.com/auth/x', 'https://account.com/auth/x'],
  ['https://m.login.gov/auth/x', 'https://login.gov/auth/x'],
  ['https://m.login.gov/a/x', 'https://login.gov/a/x'],
  ['https://docs.auth0.com/guide', 'https://auth0.com/guide'],
  // A host below the one that was reached and the same host behind "www.".
  ['https://m.id.example.com/auth/x', 'https://id.example.com/auth/x'],
  ['https://www.id.example.com/auth/x', 'https://id.example.com/auth/x'],
  // Names that only hold a word of the lists.
  ...['grid', 'valid', 'idea', 'authors', 'myidp'].map((name) => ['https://app.example.com/auth/a', `https://${name}.example.com/auth/a`] as const),
  // On another path "id.", "identity." and "account." do not count.
  ...['idpx', 'myidp', 'id', 'identity', 'account'].map((name) => ['https://app.example.com/inbox', `https://${name}.example.com/start`] as const),
  [`${site}/brand`, 'https://identity.example.com/'],
  // A host of one label has no dot behind its name.
  ['http://intranet/inbox', 'http://sso/start'],
  // A site whose own name is such a name, behind "www.", with a number or "idp.".
  ['http://wiki.lan/', 'http://www.auth.lan/start'],
  ['https://sho.rt/abc', 'https://www.login.gov/'],
  ['https://sho.rt/abc', 'https://auth0.com/blog/a'],
  ['https://sho.rt/abc', 'https://www.auth0.com/blog/a'],
  ['https://sho.rt/abc', 'https://login2.com/x'],
  ['https://sho.rt/abc', 'https://idp.org/'],
  // A visit that stays on its host, also behind "www." or on another port.
  ['https://www.login.com/a', 'https://login.com/home'],
  ['http://login.com:8080/a', 'https://login.com/home'],
  ['https://login2.example.com/a', 'https://login2.example.com/b'],
  ['http://login2.example.com:8080/a', 'https://login2.example.com/b'],
  // The same path on the host that was reached, from a host below it and with a last dot.
  ['https://m.id.example.com/auth/x', 'https://www.id.example.com/auth/x'],
  ['https://id.example.com./auth/x', 'https://id.example.com/auth/x'],
  // A visit that began on a host for signing in.
  ['https://login.example.com/apps', 'https://accounts.example.com/start'],
  ['https://auth.lan/a', 'https://login.example.com/start'],
  ['https://login.com/a', 'https://login.example.com/start'],
  ['https://login.gov/a', 'https://idp.login.gov/x'],
  ['https://accounts.example.com/a', 'https://login.example.com/b'],
  ['https://signin.example.com/a', 'https://login.example.com/b'],
  ['https://sso.example.com/a', 'https://accounts.example.com/b'],
  ['https://auth.example.com/a', 'https://login.example.com/b'],
  // The same path with the same two fields in its query.
  [`${site}/docs/auth/x?a=1&b=2`, 'https://docs.example.com/docs/auth/x?a=1&b=2'],
  // The same path from a host below "id." or "identity.", which are also names of other things.
  ['https://m.id.example.com/inbox', 'https://id.example.com/inbox'],
  ['https://m.identity.example.com/x', 'https://identity.example.com/x'],
  // The same path from a host below one of the wider names, and from a host for signing in below another one.
  ['https://app.login2.example.com/inbox', 'https://login2.example.com/inbox'],
  ['https://app.idp.example.com/inbox', 'https://idp.example.com/inbox'],
  ['https://docs.auth0.gv.at/a', 'https://auth0.gv.at/a'],
  ['https://auth.login.example.com/auth/a', 'https://login.example.com/auth/a'],
  // The same path from a host below a site that is itself named like a host for signing in.
  ['https://docs.login.com/', 'https://login.com/'],
  ['https://app.auth.lan/', 'https://auth.lan/'],
  // The same path on the same host for signing in, without "www." or on another port.
  ['https://www.login.example.com/inbox', 'https://login.example.com/inbox'],
  ['https://login.example.com:8080/auth/a', 'https://login.example.com/auth/a'],
  ['https://www.login.example.com:8080/auth/a', 'https://login.example.com/auth/a'],
  // A site whose own name is such a name, under two letters of a country behind a part such as "co".
  [`${site}/inbox`, 'https://www.sso.go.th/start'],
  ['https://it.sso.go.th/a', 'https://www.sso.go.th/b'],
  [`${site}/inbox`, 'https://www.login.co.il/start'],
  [`${site}/inbox`, 'https://idp.org.il/start'],
  // Each part that makes an ending with the two letters of a country.
  ...['ac', 'co', 'com', 'edu', 'go', 'gob', 'gov', 'mil', 'ne', 'net', 'nom', 'or', 'org'].map((kind) => [`${site}/inbox`, `https://auth0.${kind}.il/start`] as const),
  // Two hosts of one site under such an ending and a host that is such an ending itself.
  ['https://www.shop.co.il/cart', 'https://m.shop.co.il/cart'],
  [`${site}/inbox`, 'https://co.il/start'],
] as const) {
  test(`not a sign-in page: ${requested} to ${final}`, () => assert.equal(sentToSignIn(requested, final), false))
}

test('an address is shown without its query, and only its scheme when it is not on the web', () => {
  assert.equal(shownAddress('https://ada:pw@example.com/a/b?q=1#x'), 'https://example.com/a/b')
  assert.equal(shownAddress(`https://example.com/${'x'.repeat(10_000)}`).length, 2_000)
  for (const [address, scheme] of [
    [`data:text/html,${'x'.repeat(1_500_000)}`, 'data:'],
    ['blob:http://127.0.0.1:80/id', 'blob:'],
    ['about:srcdoc', 'about:'],
  ] as const) {
    assert.equal(shownAddress(address), `${scheme} (not a web address)`)
  }
  assert.equal(shownAddress(''), '(not a web address)')
})

test('a long scheme is cut', () => {
  const address = `${'x'.repeat(100)}:y`
  assert.equal(shownAddress(address), `${'x'.repeat(50)} (not a web address)`)
  assert.equal(loggedAddress(address), 'x'.repeat(50))
})

test('the longest host that can be reached stays whole with its port', () => {
  const origin = `https://${'a.'.repeat(127)}:65535`
  assert.equal(origin.length, 268)
  assert.equal(cutAddress(`${origin}/${'x'.repeat(500)}`, 300), `${origin}/${'x'.repeat(31)}`)
})

for (const [address, logged] of [
  ['https://example.com/a/b', 'https://example.com/a/b'],
  ['https://ada:secret@example.com:8443/a?q=1#secret', 'https://example.com:8443/a?q=…'],
  ['https://example.com/?q=secret&page=2', 'https://example.com/?q=…&page=…'],
  ['https://example.com/?q=a=secret=b&r=1', 'https://example.com/?q=…&r=…'],
  // A part of the value or a separator of its own. Both ways nothing of it stays.
  ['https://example.com/?q=a;secret;b=secret', 'https://example.com/?q=…'],
  ['https://example.com/?q=a%26secret%3Dsecret+secret', 'https://example.com/?q=…'],
  ['https://example.com/?q=&r=', 'https://example.com/?q=…&r=…'],
  ['https://example.com/?secret&q=secret&secret&q=secret', 'https://example.com/?…&q=…&…&q=…'],
  ['https://example.com/?two+secret+words', 'https://example.com/?…'],
  ['https://example.com/?a%20b=secret', 'https://example.com/?a%20b=…'],
  ['https://example.com/?q=secret?secret', 'https://example.com/?q=…'],
  ['https://example.com/?', 'https://example.com/'],
  ['about:blank', 'about:'],
  ['data:text/html,secret?a=secret', 'data:'],
  ['blob:https://example.com/secret', 'blob:'],
  ['chrome-error://chromewebdata/', 'chrome-error:'],
  ['', undefined],
  ['secret', undefined],
] as const) {
  test(`in the activity log: ${address || 'nothing'}`, () => assert.equal(loggedAddress(address), logged))
}

test('a long address is cut in the activity log', () => {
  assert.equal(loggedAddress(`https://example.com/${'x'.repeat(4_980)}`)?.length, 2_000)
  assert.equal(loggedAddress(`https://example.com/?q=${'x'.repeat(4_980)}&r=1`), 'https://example.com/?q=…&r=…')
})

test('addresses of one site have the same last two labels in their host', () => {
  assert.equal(siteOf('https://a.b.example.com:8443/x?y'), 'example.com')
  assert.equal(siteOf('http://example.com/'), 'example.com')
  assert.equal(siteOf('http://localhost/'), 'localhost')
  for (const address of ['', 'about:blank', 'about:srcdoc', 'data:text/html,x']) assert.equal(siteOf(address), null, address)
})

for (const [address, name] of [
  ['https://example.com/', 'example.com'],
  ['https://www.example.com:8443/a?b', 'example.com'],
  ['https://a.b.example.com/', 'example.com'],
  ['HTTPS://App.EXAMPLE.Com/', 'example.com'],
  ['https://app.example.com./', 'example.com'],
  ...['co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'com.au', 'net.au', 'org.au', 'co.nz', 'co.jp', 'ne.jp', 'or.jp'].map((ending) => [`https://app.example.${ending}/`, `example.${ending}`] as const),
  ...['co.kr', 'co.in', 'co.za', 'com.br', 'com.mx', 'com.ar', 'com.tr', 'com.cn', 'com.hk', 'com.sg', 'com.tw'].map((ending) => [`https://app.example.${ending}/`, `example.${ending}`] as const),
  ['https://co.uk/', 'co.uk'],
  ['http://127.0.0.1:3000/', '127.0.0.1'],
  ['http://10.1.0.1/', '10.1.0.1'],
  ['http://[::1]:3000/', '[::1]'],
  ['http://localhost:3000/', 'localhost'],
  ['http://app.x.localhost/', 'x.localhost'],
  ['http://api.x.localhost/', 'x.localhost'],
  ['http://router/', 'router'],
  ['about:blank', null],
  ['data:text/html,x', null],
  ['', null],
] as const) {
  test(`the registered name of ${address || 'an empty address'} is ${name}`, () => {
    assert.equal(registeredName(address), name)
  })
}
