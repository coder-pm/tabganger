import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mayTestValue } from '../../src/selectors.ts'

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
  // What a reader of CSS gets wrong when it is not the browser itself.
  '#pw:is([url(x")], [value^="s"])',
  "#pw:is('\\41\n', [value^=\"s\"])",
  '#pw:is(\0url(x")"), [value^="s"])',
  '[va\\\nlue="a"]',
  '[\\76\r\nalue="a"]',
  '[\\76\falue="a"]',
  '[\\76\talue="a"]',
  // These have the word in them and test no value. They are refused too.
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
]
const harmless = [
  '[ \\v\n]',
  'input[name=q]',
  '#go',
  'a[href^="/x"]',
  '[name="val"] + [id="ue"]',
  '#va-lue',
  '[\\76 alu]',
  '[\\110000 valu]',
  'input:checked',
  '',
  '\\',
  '[',
]

const STATES = ['valid', 'invalid', 'in-range', 'out-of-range', 'placeholder-shown', 'user-valid', 'user-invalid', 'autofill', '-webkit-autofill', 'blank', 'dir(rtl)']

test('a selector with a pseudo class that depends on a value is told from others, however it is written', () => {
  for (const state of STATES) {
    const [first = '', rest] = [state[0], state.slice(1)]
    const code = first.charCodeAt(0).toString(16)
    for (const name of [state, state.toUpperCase(), `\\${code} ${rest}`, `\\0000${code}${rest}`, `/**/${state}`, `/* \\2a/ */${state}`]) {
      for (const selector of [`#pw:${name}`, `:not(:${name})`, `form:has(> :${name})`, `a, #pw:${name}`]) assert.equal(mayTestValue(selector), true, JSON.stringify(selector))
    }
  }
  for (const selector of ['.valid', '#invalid', '[aria-invalid=true]', 'a:not(.blank)', 'input:required', 'input:checked', ':disabled', 'p:first-child', '[dir=rtl]', '.a:/* */hover']) {
    assert.equal(mayTestValue(selector), false, JSON.stringify(selector))
  }
})

test('a selector with the word "value" in it is told from others, however it is written', () => {
  for (const selector of testing) assert.equal(mayTestValue(selector), true, JSON.stringify(selector))
  for (const selector of harmless) assert.equal(mayTestValue(selector), false, JSON.stringify(selector))
})
