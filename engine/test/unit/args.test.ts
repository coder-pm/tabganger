import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseArguments } from '../../src/args.ts'

test('no arguments means the app started the engine', () => {
  assert.deepEqual(parseArguments([]), { mode: 'managed' })
})

test('standalone keeps the sandbox on and asks for approvals unless told otherwise', () => {
  assert.deepEqual(parseArguments(['--standalone']), {
    mode: 'standalone',
    port: 7717,
    approve: 'ask',
    sandbox: true,
  })
})

const wrong = [
  ['--standalone', '--unknown'],
  ['--standalone', 'extra'],
  ['--standalone', '--port', '0'],
  ['--standalone', '--port', '1e3'],
  ['--standalone', '--approve', 'always'],
  ['--data-dir', '/tmp/x'],
]
for (const argv of wrong) {
  test(`${argv.join(' ')} is refused`, () => assert.equal(parseArguments(argv), null))
}
