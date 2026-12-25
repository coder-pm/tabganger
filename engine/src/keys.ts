const NAMED = ['Enter', 'Tab', 'Escape', 'Backspace', 'Delete', 'Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown']

const NAMES = new Map([
  ...NAMED.map((name) => [name.toLowerCase(), name] as const),
  ['return', 'Enter'],
  ['numpadenter', 'Enter'],
  ['\r', 'Enter'],
  ['\n', 'Enter'],
  [' ', 'Space'],
])

const MODIFIERS = new Map([
  ['shift', 'Shift'],
  ['cmd', 'Meta'],
  ['command', 'Meta'],
  ['meta', 'Meta'],
  ['ctrl', 'Control'],
  ['control', 'Control'],
])

const COMBINATIONS = new Set(['Shift+Tab', 'Meta+A', 'Control+A'])

const PRINTABLE = /^[\p{L}\p{M}\p{N}\p{P}\p{S}]$/u

/** Whether a character needs the Shift key. Goes by a US keyboard, like the browser library. */
export function needsShift(character: string): boolean {
  return /^[A-Z~!@#$%^&*()_+{}|:"<>?]$/.test(character)
}

/**
 * The one name of a key that an agent may press, or null. Everything that is not on the list is
 * refused. Paste would read the clipboard of the user, which often holds a password.
 */
export function parseKey(name: string): string | null {
  const known = NAMES.get(name.toLowerCase())
  if (known !== undefined) return known
  if (PRINTABLE.test(name)) return name
  const [modifier = '', key = '', ...more] = name.toLowerCase().split('+')
  if (more.length > 0) return null
  const combination = `${MODIFIERS.get(modifier)}+${key === 'a' ? 'A' : NAMES.get(key)}`
  return COMBINATIONS.has(combination) ? combination : null
}

/** The keys that put the caret at the end of the text in a field. */
export function textEndKey(platform: NodeJS.Platform, isNumber: boolean): string {
  if (platform !== 'darwin') return 'Control+End'
  // The arrow down would step the value of a number field down. The arrow right goes to the right end of the
  // line, which is the start of a text in Hebrew or Arabic letters. A number has none of them.
  return isNumber ? 'Meta+ArrowRight' : 'Meta+ArrowDown'
}
