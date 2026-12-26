import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ApiError, codeOf, EndedError, errorBody } from '../../src/api/errors.ts'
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

test('an error has in its answer what the page did before it, also after a sent form', () => {
  const happened = { dialogs: [{ type: 'alert', message: 'Careful' }], openedTabs: [{ id: 't_example' }] }
  const error = new ApiError('page_changed', 'The page has changed.', { index: 1, results: [{}] }).with({ happened })
  assert.deepEqual(errorBody(error.with({ tabId: 't_other' })).error, {
    code: 'page_changed',
    message: 'The page has changed.',
    tabId: 't_other',
    index: 1,
    results: [{}],
    happened,
    submitted: undefined,
    headless: undefined,
  })
  assert.deepEqual(error.afterSubmit().details, { index: 1, results: [{}], happened, submitted: true })
})
