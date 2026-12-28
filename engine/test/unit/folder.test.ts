import assert from 'node:assert/strict'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { typedFolder, withHome } from '../../src/cli/folder.ts'
import { setEnvironment } from '../helpers/cleanup.ts'

const home = homedir()

test('a typed folder is read as a shell reads it', () => {
  for (const [text, folder, platform = 'darwin'] of [
    ['/x/shots', '/x/shots'],
    ['  /x/shots ', '/x/shots'],
    ['/x/shots\t', '/x/shots'],
    ['shots/a', resolve('shots/a')],
    ['~', home],
    ['~/a b', join(home, 'a b')],
    ["'~/a b'", join(home, 'a b')],
    ['"/x/a b"', '/x/a b'],
    ["'/x/plain'", '/x/plain'],
    [String.raw`'/x/a\b'`, String.raw`/x/a\b`],
    [String.raw`/x/My\ Folder`, '/x/My Folder'],
    [String.raw`/x/a\(1\)`, '/x/a(1)'],
    [String.raw`/x/a\\b`, String.raw`/x/a\b`],
    ['/x/a\\', '/x/a'],
    ["'/x/a", resolve("'/x/a")],
    [`/x/a"`, '/x/a"'],
    [`'/x/a"`, resolve(`'/x/a"`)],
    ["'/x/a\u2028b'", '/x/a\u2028b'],
    [String.raw`C:\Users\a\shots`, resolve(String.raw`C:\Users\a\shots`), 'win32'],
    [String.raw`"C:\My Folder"`, resolve(String.raw`C:\My Folder`), 'win32'],
    [String.raw`~\shots`, resolve(String.raw`${home}\shots`), 'win32'],
  ] as Array<[string, string, NodeJS.Platform?]>) {
    assert.deepEqual(typedFolder(text, platform), { path: folder }, text)
  }
  for (const [text, fault] of [
    ["''", 'empty'],
    ['""', 'empty'],
    ['\\', 'empty'],
    ['~nobody/x', 'user'],
    ['~nobody', 'user'],
    ['/x/a\x1b[A', 'character'],
    ['/x/a\tb', 'character'],
    ['/x/a\x07b', 'character'],
    ['"/x/a\x7f"', 'character'],
  ] as const) {
    assert.deepEqual(typedFolder(text, 'darwin'), { fault }, JSON.stringify(text))
  }
})

test('only a tilde that stands alone at the start is the home folder', () => {
  for (const [path, whole, platform = 'darwin'] of [
    ['~', home],
    ['~/x', `${home}/x`],
    ['~x', '~x'],
    ['a/~', 'a/~'],
    ['/abs', '/abs'],
    [String.raw`~\x`, String.raw`~\x`],
    [String.raw`~\x`, String.raw`${home}\x`, 'win32'],
    ['~/x', `${home}/x`, 'win32'],
  ] as Array<[string, string, NodeJS.Platform?]>) {
    assert.equal(withHome(path, platform), whole, `${path} on ${platform}`)
  }
})

test('a home folder is taken as it is written', (t) => {
  // In the text of a replacement these two characters stand for what was found.
  const odd = '/x/a$&b'
  setEnvironment(t, { HOME: odd, USERPROFILE: odd })
  assert.equal(withHome('~'), odd)
  assert.deepEqual(typedFolder('~/shots'), { path: `${odd}/shots` })
})
