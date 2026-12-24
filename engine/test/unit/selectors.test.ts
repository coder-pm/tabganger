import assert from 'node:assert/strict'
import { test } from 'node:test'
import { testsValue } from '../../src/selectors.ts'

const testing = [
  '[value]',
  '[value="a"]',
  'input[value^=a i]',
  '[ value ]',
  '[\n\tvalue\f^="a"]',
  '[VALUE*="a"]',
  '[VaLuE~="a"]',
  // Escapes.
  '[\\76 alue="a"]',
  '[\\56 alue="a"]',
  '[\\000076alue="a"]',
  '[v\\61lue="a"]',
  '[v\\61\r\nlue="a"]',
  '[val\\ue="a"]',
  '[\\v\\61 \\l\\u\\65="a"]',
  // With a namespace.
  '[|value="a"]',
  '[*|value="a"]',
  '[ns|value="a"]',
  // Comments.
  '[/**/value="a"]',
  '[/* [ */ value/**/="a"]',
  '/* " */[value="a"]',
  // Inside of others and in a list.
  ':is([value="a"])',
  ':not([value="a"])',
  ':where(:is(b, [value="a"]))',
  'form:has(> input[value="a"])',
  ':nth-child(1 of [value="a"])',
  'a, b, [value="a"]',
  // The browser closes what the end leaves open.
  '[value="a',
  ':is([value="a"',
  // What looks like a string or an address and is none. The browser drops only that part of the list.
  ':is(url(x"), [value="a"])',
  ':is(\\75rl(x"), [value="a"])',
  ':is(<!--url(x"), [value="a"])',
  ':is("\n, [value="a"])',
  ':is(#url("), [value="b"], "), [value="a"])',
  '[title="\\""][value="a"]',
]
const harmless = [
  'input[name=q]',
  '#value',
  '.value',
  'value',
  '[data-value="a"]',
  '[values="a"]',
  '[value-x]',
  '[aria-valuenow="1"]',
  '[name=value]',
  '[name="[value]"]',
  "[name='\\'[value]']",
  '[name|=value]',
  '[value|name]',
  '#\\[value\\]',
  'a/* [value] */b',
  '[ \\v\n]',
  'input:checked',
  '',
  '\\',
  '[',
]

test('a selector that tests the attribute "value" is told from others', () => {
  for (const selector of testing) assert.equal(testsValue(selector), true, JSON.stringify(selector))
  for (const selector of harmless) assert.equal(testsValue(selector), false, JSON.stringify(selector))
})
