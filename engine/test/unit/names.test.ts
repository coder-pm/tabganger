import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isProfileId, nameKey, parseName } from '../../src/names.ts'

test('a name is stored trimmed and in composed form', () => {
  assert.deepEqual(parseName('  Cafe\u0301 '), { ok: true, name: 'Caf\u00e9' })
})

test('names that look the same have the same key', () => {
  assert.equal(nameKey('Cafe\u0301'), nameKey('CAF\u00c9'))
  assert.equal(nameKey('\uff37ork'), nameKey('work'))
  // An unseen character between a letter and its accent.
  assert.equal(nameKey('Cafe\u034f\u0301'), nameKey('Caf\u00e9'))
  assert.notEqual(nameKey('work'), nameKey('work 2'))
})

// The small form of these capitals is two characters that make up one.
for (const [small, capital] of [['\u1e97', 'T\u0308'], ['\u1e96', 'H\u0331'], ['\u01f0', 'J\u030c']] as const) {
  test(`${small} and its capital have the same key`, () => assert.equal(nameKey(small), nameKey(capital)))
}

// A capital that has another small form is left out, such as the SS of a German sharp s.
test('no character makes another name by its case alone, and the key of a key is the key', () => {
  const wrong: string[] = []
  for (let code = 0; code < 0x110000; code++) {
    const name = String.fromCodePoint(code)
    if (!name.isWellFormed()) continue
    const key = nameKey(name)
    if (nameKey(key) !== key) wrong.push(`key of ${code.toString(16)}`)
    const capital = name.toUpperCase()
    const others = [name.toLowerCase(), ...(capital.toLowerCase().normalize('NFC') === name ? [capital] : [])].filter((other) => other !== name)
    if (others.length === 0 || !parseName(name).ok) continue
    if (others.some((other) => parseName(other).ok && nameKey(other) !== key)) wrong.push(`case of ${code.toString(16)}`)
  }
  // The Greek lunate sigma and its capital still have two keys: NFKC turns one into a final sigma and the other into a plain one.
  assert.deepEqual(wrong, ['case of 3f2', 'case of 3f9'])
})

for (const [what, unseen] of [
  ['a variation selector', '\ufe0f'],
  ['a Hangul filler', '\u3164'],
  ['a combining grapheme joiner', '\u034f'],
  ['a braille blank', '\u2800'],
  ['an empty note', '\u{1d159}'],
  ['a full Egyptian blank', '\u{13441}'],
  ['a half Egyptian blank', '\u{13442}'],
  ['a Khitan filler', '\u{16fe4}'],
] as const) {
  test(`${what} does not make another name and is no name by itself`, () => {
    assert.equal(nameKey(`work${unseen}`), nameKey('work'))
    assert.equal(nameKey(`wo${unseen}rk`), nameKey('work'))
    assert.equal(parseName(unseen).ok, false)
    assert.equal(parseName(`${unseen} ${unseen}`).ok, false)
  })
}

test('an emoji keeps its variation selector', () => {
  assert.deepEqual(parseName('\u2764\ufe0f'), { ok: true, name: '\u2764\ufe0f' })
})

test('a name has 1 to 64 characters', () => {
  assert.equal(parseName('   ').ok, false)
  assert.equal(parseName('a').ok, true)
  assert.equal(parseName('a'.repeat(64)).ok, true)
  assert.equal(parseName('a'.repeat(65)).ok, false)
  // One character for a reader, two code units for JavaScript.
  assert.equal(parseName('\u{1f98a}'.repeat(64)).ok, true)
})

const refused: Array<[string, string]> = [
  ['a control character', 'wo\u0007rk'],
  ['a line break', 'wo\nrk'],
  ['a zero-width space', 'wo\u200brk'],
  ['a right-to-left mark', 'work\u200f'],
  ['a line separator', 'wo\u2028rk'],
  ['a paragraph separator', 'wo\u2029rk'],
  ['half a surrogate pair', 'wo\ud83erk'],
  ['the shape of an id', 'p_k3v5x2m4q7ab'],
  ['the shape of an id in capitals', 'P_K3V5X2M4Q7AB'],
]
for (const [what, name] of refused) {
  test(`a name with ${what} is refused`, () => {
    assert.equal(parseName(name).ok, false)
  })
}

test('an id has nothing in front of it', () => {
  assert.equal(isProfileId('p_k3v5x2m4q7ab'), true)
  for (const text of ['xp_k3v5x2m4q7ab', '../p_k3v5x2m4q7ab', '\np_k3v5x2m4q7ab']) assert.equal(isProfileId(text), false, text)
})
