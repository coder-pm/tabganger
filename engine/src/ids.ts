import { randomBytes } from 'node:crypto'

const ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567'

/** An id such as `p_k3v5x2m4q7ab`. */
export function randomId(prefix: 'p' | 't'): string {
  // 256 is a multiple of 32, so every letter is equally likely.
  const letters = [...randomBytes(12)].map((byte) => ID_ALPHABET.charAt(byte % 32))
  return `${prefix}_${letters.join('')}`
}
