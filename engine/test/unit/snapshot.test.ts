import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { SnapshotNode } from '../../src/snapshot.ts'
import { snapshotText, withFullLinks } from '../../src/snapshot.ts'

const LONG = 'x'.repeat(901)

test('a name that is too long for the line is a text below it, for every role and beside a value', () => {
  assert.equal(snapshotText([{ role: 'link', name: LONG.slice(1), url: '/a' }]), `- link "${LONG.slice(1)}":\n  - /url: /a`)
  assert.equal(snapshotText([{ role: 'link', name: LONG, url: '/a' }]), `- link:\n  - /url: /a\n  - text: ${LONG}`)
  assert.equal(snapshotText([{ role: 'heading', name: LONG, level: 2 }]), `- heading [level=2]:\n  - text: ${LONG}`)
  assert.equal(snapshotText([{ role: 'textbox', name: LONG, text: 'value' }]), `- textbox:\n  - text: ${LONG}\n  - text: value`)
})

test('a long name is not repeated when its text is in the element', () => {
  const cells: SnapshotNode[] = [{ role: 'cell', name: LONG }, { role: 'cell', children: ['more', { role: 'link', name: 'end' }] }]
  assert.equal(
    snapshotText([{ role: 'row', name: `${LONG} more end`, children: cells }]),
    `- row:\n  - cell:\n    - text: ${LONG}\n  - cell:\n    - text: more\n    - link "end"`,
  )
})

test('an address that is full or can not be resolved stays as it is', async () => {
  const nodes = (urls: string[]): SnapshotNode[] => urls.map((url) => ({ role: 'link', url }))
  const kept = ['https://example.com/a b', 'mailto:a@example.com', 'data:text/html,\u2026', 'http://[']
  assert.deepEqual(await withFullLinks(nodes(kept), 'https://example.com/'), nodes(kept))
  assert.deepEqual(await withFullLinks(nodes(['/a']), 'about:blank'), nodes(['/a']))
  assert.deepEqual(await withFullLinks(nodes(['', '#b', '../c']), 'https://example.com/x/y'), nodes(['https://example.com/x/y', 'https://example.com/x/y#b', 'https://example.com/c']))
})

test('an address that would get longer than 2,048 characters stays as it is', async () => {
  const base = `https://example.com/${'x'.repeat(2_026)}/`
  const nodes: SnapshotNode[] = [{ role: 'link', url: 'a' }, { role: 'link', url: 'ab' }, { role: 'link', url: '/ab' }]
  assert.deepEqual(await withFullLinks(nodes, base), [{ role: 'link', url: `${base}a` }, { role: 'link', url: 'ab' }, { role: 'link', url: 'https://example.com/ab' }])
})
