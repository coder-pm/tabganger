import assert from 'node:assert/strict'
import { test } from 'node:test'
import { visible } from '../../src/cli/visible.ts'
import { fitted, pageParts, placeLines, textLines } from '../../src/client/page-text.ts'

const PLACE = { url: 'https://forum.example/1', title: 'Knots' }
const HEAD = 'Address: https://forum.example/1\nTitle: Knots\n'
const MARK = ' [this line goes on in the next part]'
const MARK_AT_START = '[this line goes on from the part before] '
const parts = (snapshot: string, place = PLACE): string[] => pageParts({ ...place, snapshot }, visible)

test('a short page is one part and an empty one too', () => {
  assert.deepEqual(parts('- text: a\n- text: b'), [`${HEAD}- text: a\n- text: b`])
  assert.deepEqual(parts(''), [HEAD])
})

test('parts end at the end of a line, are as full as they can be and lose nothing', () => {
  const lines = Array.from({ length: 900 }, (_, n) => `- text: line ${n} ${'x'.repeat(n % 97)}`)
  const all = parts(lines.join('\n'))
  assert.ok(all.length > 2)
  const bodies = all.map((part) => {
    assert.ok(part.startsWith(HEAD) && part.length <= 20_000)
    return part.slice(HEAD.length)
  })
  assert.equal(bodies.join('\n'), lines.join('\n'))
  for (const [n, body] of bodies.slice(1).entries()) assert.ok((all[n]?.length ?? 0) + 1 + body.indexOf('\n') > 20_000, 'the next line did not fit')
})

test('a part can have exactly 20,000 characters', () => {
  const room = 20_000 - HEAD.length
  assert.deepEqual(parts('x'.repeat(room)).map(({ length }) => length), [20_000])
  assert.deepEqual(parts(`${'x'.repeat(room - 2)}\ny`).map(({ length }) => length), [20_000])
  assert.equal(parts(`${'x'.repeat(room - 1)}\ny`).length, 2)
})

test('a line that is longer than a part is cut at a whole character, with a mark', () => {
  for (const start of ['', 'a']) {
    const line = start + '😀'.repeat(25_000)
    const all = parts(`- before\n${line}\n- after`)
    const [first, ...rest] = all.map((part) => part.slice(HEAD.length))
    assert.equal(first, '- before')
    assert.ok(all.every((part) => part.length <= 20_000 && part.isWellFormed()))
    assert.ok(rest.slice(0, -1).every((part) => part.endsWith(MARK)))
    assert.ok(!rest[0]?.startsWith('[') && rest.slice(1).every((part) => part.startsWith(MARK_AT_START)))
    assert.equal(rest.map((part) => part.replace(MARK, '').replace(MARK_AT_START, '')).join(''), `${line}\n- after`)
  }
})

test('a deep element keeps its indent and unseen characters in the content get a mark', () => {
  const [part] = parts(`${' '.repeat(40)}- text: a\u202eb\u2028- fake${' '.repeat(12)}c`)
  assert.equal(part, `${HEAD}${' '.repeat(40)}- text: a[U+202E]b[U+2028]- fake[12 spaces]c`)
})

test('an address and a title stay in one line each and have a limit', () => {
  const [address = '', title = ''] = placeLines({ url: `https://a.example/${'x'.repeat(8_000)}`, title: `a\nb\r\n${'\u200b'.repeat(400)}` }, visible, ' of tab t_1')
  assert.match(address, /^Address of tab t_1: https:\/\/a\.example\/x{1982} \[cut, the whole text has 8018 characters\]$/)
  assert.match(title, /^Title of tab t_1: a⏎b⏎(\[U\+200B\])+\S* \[cut, the whole text has 405 characters\]$/)
  assert.ok(title.length < 600)
  // The marks can make a text nine times as long. There is always room for the content.
  const [part = ''] = parts('- text: a', { url: '\u200b'.repeat(9_000), title: '\u200b'.repeat(9_000) })
  assert.ok(part.endsWith('\n- text: a') && part.length < 3_000)
})

test('only the first 20 of many texts are listed', () => {
  assert.deepEqual(textLines('Dialog', ['a\nb'], visible), ['Dialog: a⏎b'])
  const lines = textLines('Dialog', Array.from({ length: 23 }, (_, n) => String(n)), visible)
  assert.deepEqual([lines.length, lines[19], lines[20]], [21, 'Dialog: 19', 'Dialog: [3 more are left out]'])
})

test('lines that fit into one result stay and of others the first ones do', () => {
  const fits = ['a'.repeat(9_999), 'b'.repeat(10_000)]
  assert.deepEqual(fitted(fits), fits)
  assert.deepEqual(fitted([]), [])
  assert.deepEqual(fitted([...fits, '']), [fits[0], '[2 more lines are left out. They did not fit.]'])
  assert.deepEqual(fitted(['a', 'b'.repeat(19_999)]), ['a', '[1 more line is left out. It did not fit.]'])
  // A short line after the one that does not fit is left out too. Otherwise the list would have a hole.
  assert.deepEqual(fitted(['a', 'b'.repeat(20_000), 'c']), ['a', '[2 more lines are left out. They did not fit.]'])
  const many = fitted(Array.from({ length: 2_000 }, () => 'x'.repeat(100)))
  assert.ok(many.join('\n').length <= 20_000)
  assert.equal(many.at(-1), `[${2_001 - many.length} more lines are left out. They did not fit.]`)
})
