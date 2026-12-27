import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomLetters } from '../../src/ids.ts'

test('random letters are taken from all 32 of the alphabet', () => {
  assert.deepEqual([...new Set(randomLetters(5_000))].sort().join(''), '234567abcdefghijklmnopqrstuvwxyz')
})
