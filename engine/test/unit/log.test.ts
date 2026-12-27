import assert from 'node:assert/strict'
import { test } from 'node:test'
import { log, setLogLevel } from '../../src/log.ts'
import { captureLog } from '../helpers/log.ts'

test('only lines from the chosen level on are written', (t) => {
  const written = captureLog(t)
  t.after(() => setLogLevel('info'))
  const levels = (): string[] => {
    const before = written().length
    log.debug('zero')
    log.info('one')
    log.warn('two')
    log.error('three')
    return written().slice(before).split('\n').slice(0, -1).map((line) => line.split(' ').slice(1).join(' '))
  }
  assert.deepEqual(levels(), ['info one', 'warn two', 'error three'])
  setLogLevel('debug')
  assert.deepEqual(levels(), ['debug zero', 'info one', 'warn two', 'error three'])
  setLogLevel('warn')
  assert.deepEqual(levels(), ['warn two', 'error three'])
  setLogLevel('error')
  assert.deepEqual(levels(), ['error three'])
})

test('a value with a space, a quote or a line break stays in its line and its field', (t) => {
  const written = captureLog(t)
  log.info('x', { a: 'b\n2026 error made up', c: '', d: 'e=f', g: 'h"i', j: 'k' })
  assert.match(written(), /^\S+ info x a="b\\n2026 error made up" c="" d="e=f" g="h\\"i" j=k\n$/)
})
