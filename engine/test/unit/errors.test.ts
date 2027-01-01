import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ApiError, codeOf, EndedError, errorBody, GaveUpError } from '../../src/api/errors.ts'
import { errorFields } from '../../src/errors.ts'
import { lost, STALE } from '../../src/submits.ts'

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
    mayHaveSent: undefined,
    headless: undefined,
  })
  assert.deepEqual(error.afterSubmit().details, { index: 1, results: [{}], happened, submitted: true })
})

test('a warning about data that may have gone out keeps the whole message', () => {
  const warning = ' This call may have sent data to the site before that. Read the content of the page before you repeat anything.'
  for (const message of ['The page did not answer. Nothing was pressed. Try again.', 'Nothing was sent. Read the content again, then try again.', 'No tab.']) {
    const error = new ApiError('page_changed', message, { index: 1 })
    const warned = error.afterMaybeSending()
    assert.deepEqual([warned.message, warned.details], [message + warning, { index: 1, mayHaveSent: true }])
    assert.equal((errorBody(warned).error as Record<string, unknown>).mayHaveSent, true)
  }
  const cut = new ApiError('page_changed', 'The page has changed. Nothing was sent. Try again.').afterSubmit()
  assert.equal(cut.message, 'The page has changed. This call can have sent a form before that. Read the content of the page before you do anything else.')
  assert.equal(cut.details.mayHaveSent, undefined)
  const told = new ApiError('page_changed', 'The page took the text and may have sent it. The rest was not typed.', { index: 1, mayHaveSent: true })
  const same = told.afterMaybeSending()
  assert.deepEqual([same.message, same.details], [told.message, told.details])
  // A form that went out says more.
  assert.deepEqual(told.afterSubmit().details, { index: 1, submitted: true })
  const ended = new EndedError('client_gone', 'internal', 'The client closed the connection.').afterMaybeSending()
  assert.ok(ended instanceof EndedError)
  assert.equal(ended.reason, 'client_gone')
})

// The next two tests write the texts out, so that whoever changes one also sees what its short form says then.
test('after a sent form the error of a changed form says only what happened', () => {
  assert.equal(
    STALE,
    'The form or the page did not stay the same during this call, or the engine could not check that. This call sent nothing after that. A script of the page can have sent the data or can still send it. Read the content again before you try again.',
  )
  const error = new ApiError('approval_stale', STALE).afterSubmit()
  assert.equal(
    error.message,
    'The form or the page did not stay the same during this call, or the engine could not check that. This call can have sent a form before that. Read the content of the page before you do anything else.',
  )
  assert.deepEqual([error.code, error.details], ['approval_stale', { submitted: true }])
})

test('after a sent form the error of a form that was gone before the question says only what happened', () => {
  assert.equal(
    lost().message,
    'The page tried to send a form that did not stay the same or that the engine could not check. The engine did not let that form go. A script of the page can have sent the data or can still send it. Read the content, then decide how to go on.',
  )
  const error = lost().afterSubmit()
  assert.equal(
    error.message,
    'The page tried to send a form that did not stay the same or that the engine could not check. This call can have sent a form before that. Read the content of the page before you do anything else.',
  )
  assert.deepEqual([error.code, error.details], ['approval_stale', { submitted: true }])
})

test('an error of an action that gave up by itself stays one with more details and other words', () => {
  const error = new GaveUpError('The page is still loading. Wait again.')
  for (const one of [error, error.with({ index: 1 }), error.afterSubmit(), error.afterMaybeSending(), error.afterClose()]) {
    assert.ok(one instanceof GaveUpError)
    assert.deepEqual([one.code, one.status], ['timeout', 504])
  }
  assert.deepEqual(error.with({ index: 1 }).with({ tabId: 't_example' }).details, { index: 1, tabId: 't_example' })
})

test('an error after which the tab was closed keeps the whole message and its details', () => {
  const details = { index: 1, results: [{}], mayHaveSent: true as const }
  const error = new ApiError('bad_request', 'The text is too long. Nothing was sent. Try again.', details).afterClose()
  assert.equal(error.message, 'The text is too long. Nothing was sent. Try again. The page did not answer after that and the tab was closed. Open the page again first.')
  assert.deepEqual([error.code, error.details], ['bad_request', details])
})
