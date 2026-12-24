import assert from 'node:assert/strict'
import { test } from 'node:test'
import { errorFields } from '../../src/errors.ts'

test('only the class and the system code of an error may be logged', () => {
  const secret = 'https://example.com/?key=secret'
  assert.deepEqual(errorFields(new TypeError(secret)), { error: 'TypeError' })
  assert.deepEqual(errorFields(Object.assign(new Error(secret), { code: 'EACCES' })), { error: 'Error', code: 'EACCES' })
  assert.deepEqual(errorFields(secret), { error: 'string' })
})
