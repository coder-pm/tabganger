import { randomBytes } from 'node:crypto'

const ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567'

/** An id such as `p_k3v5x2m4q7ab`. */
export function randomId(prefix: 'p' | 't'): string {
  return `${prefix}_${randomLetters(12)}`
}

export function randomLetters(count: number): string {
  // 256 is a multiple of 32, so every letter is equally likely.
  return [...randomBytes(count)].map((byte) => ID_ALPHABET.charAt(byte % 32)).join('')
}
