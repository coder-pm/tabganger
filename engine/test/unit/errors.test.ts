import assert from 'node:assert/strict'
import { test } from 'node:test'
import { codeOf, EndedError } from '../../src/api/errors.ts'
import { errorFields } from '../../src/errors.ts'

test('only the class and the system code of an error may be logged', () => {
  const secret = 'https://example.com/?key=secret'
  assert.deepEqual(errorFields(new TypeError(secret)), { error: 'TypeError' })
  assert.deepEqual(errorFields(Object.assign(new Error(secret), { code: 'EACCES' })), { error: 'Error', code: 'EACCES' })
  assert.deepEqual(errorFields(secret), { error: 'string' })
})

test('an error of a call that has ended keeps its reason with more details and after a sent form', () => {
  const gone = new EndedError('client_gone', 'internal', 'The client closed the connection.')
  for (const error of [gone.with({ index: 1 }), gone.afterSubmit(), gone.afterSubmit().with({ tabId: 't_example' })]) {
    assert.ok(error instanceof EndedError)
    assert.deepEqual([error.reason, error.code, codeOf(error)], ['client_gone', 'internal', 'client_gone'])
  }
  assert.deepEqual(gone.with({ index: 1 }).afterSubmit().details, { index: 1, submitted: true })
})
