import assert from 'node:assert/strict'
import { test } from 'node:test'
import { needsShift, parseKey, textEndKey } from '../../src/keys.ts'

const ALLOWED: Record<string, string[]> = {
  Enter: ['Enter', 'enter', 'ENTER', 'Return', 'NumpadEnter', 'numpadenter', '\r', '\n'],
  Tab: ['Tab', 'tab'],
  'Shift+Tab': ['Shift+Tab', 'shift+tab', 'SHIFT+TAB'],
  Escape: ['Escape', 'escape'],
  Backspace: ['Backspace'],
  Delete: ['Delete', 'delete'],
  Space: ['Space', 'space', ' '],
  ArrowUp: ['ArrowUp', 'arrowup'],
  ArrowDown: ['ArrowDown'],
  ArrowLeft: ['ArrowLeft'],
  ArrowRight: ['ArrowRight'],
  Home: ['Home'],
  End: ['End'],
  PageUp: ['PageUp', 'pageup'],
  PageDown: ['PageDown'],
  'Meta+A': ['Meta+A', 'Cmd+A', 'command+a', 'meta+a'],
  'Control+A': ['Control+A', 'Ctrl+a', 'ctrl+A'],
}

const modifiers = ['Meta', 'Cmd', 'Command', 'Control', 'Ctrl', 'meta', 'CTRL', 'ControlOrMeta', 'Shift+Meta', 'Shift+Control']
const REFUSED = [
  // Paste, copy, cut and what closes, opens or reloads something.
  ...modifiers.flatMap((modifier) => ['V', 'v', 'C', 'c', 'X', 'x', 'W', 'Q', 'T', 'N', 'R', 'P', 'S', 'L', 'Enter', 'KeyV'].map((key) => `${modifier}+${key}`)),
  'ControlOrMeta+A',
  'Shift+Insert',
  'Shift+Delete',
  'Control+Insert',
  'Insert',
  'Paste',
  'Copy',
  'Cut',
  ...Array.from({ length: 24 }, (_, n) => `F${n + 1}`),
  'Alt+F4',
  'Alt+A',
  'Meta',
  'Shift',
  'Control+',
  '+A',
  'Shift+Enter',
  'Shift+A',
  'Control+Shift+A',
  'KeyA',
  'ContextMenu',
  'constructor',
  'ab',
  '',
  '\t',
  '\u0016',
  '\u200b',
  '\ud83d',
]

test('every allowed key has one name for all its spellings', () => {
  for (const [name, spellings] of Object.entries(ALLOWED)) {
    for (const spelling of spellings) assert.equal(parseKey(spelling), name, JSON.stringify(spelling))
  }
  for (const character of ['a', 'A', '7', '+', '-', '/', '\\', 'é', 'ł', '漢', '€', '\u{1f600}']) assert.equal(parseKey(character), character)
})

test('every other key is refused', () => {
  for (const key of REFUSED) assert.equal(parseKey(key), null, JSON.stringify(key))
})

test('capital letters and the upper signs of a key need Shift', () => {
  assert.equal([...'aA1!zZ-_=+[{;:/?`~é É'].filter(needsShift).join(''), 'A!Z_+{:?~')
})

test('the key for the end of a text goes by the system and the kind of the field', () => {
  // On macOS the arrow down steps a number down, and the arrow right stays in its line.
  assert.deepEqual((['text', 'lines', 'editable'] as const).map((kind) => textEndKey('darwin', kind)), ['Meta+ArrowRight', 'Meta+ArrowDown', 'Meta+ArrowDown'])
  assert.deepEqual((['text', 'lines', 'editable'] as const).map((kind) => textEndKey('linux', kind)), ['Control+End', 'Control+End', 'Control+End'])
})
