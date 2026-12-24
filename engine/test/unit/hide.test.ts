import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Hiding, withoutCase } from '../../src/hide.ts'
import { Slices } from '../../src/slices.ts'

test('a drawn text loses a value in any case and keeps the case of the rest', async () => {
  const hiding = new Hiding(['Hunter2xyz', '\u00d6l\u03a3a\u00df', 'a7'], new Slices())
  const cases = [
    ['Loud HUNTER2XYZ End', 'Loud  End'],
    ['Oil \u00f6L\u03c2A\u00df End', 'Oil  End'],
    ['Code A7, A72', 'Code , A72'],
    // What was on both sides of a value is one too.
    ['X HUNThunter2XYZer2xyz Y', 'X  Y'],
  ] as const
  for (const [text, left] of cases) assert.equal(await hiding.hideInDrawn(text), left)
  // Every other text is compared as it is.
  assert.equal(await hiding.hideInLines('HUNTER2XYZ Hunter2xyz'), 'HUNTER2XYZ ')
})

test('a text without case is as long as before', () => {
  // The other case of the first two is longer.
  for (const letter of ['\u0130', '\u00df', '\u{10400}', '\u01c5', '\u212a']) assert.equal(withoutCase(`A${letter}B`).length, letter.length + 2, letter)
  // Letters that share a capital.
  assert.equal(withoutCase('\u00b5\u03c2\u017f'), withoutCase('\u039c\u03a3S'))
  assert.equal(withoutCase('\u{10400}'), '\u{10428}')
})
