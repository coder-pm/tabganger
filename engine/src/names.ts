const MAX_LENGTH = 64

// Control characters, invisible format characters and line or paragraph separators.
// Two names that look the same on screen must not be two different profiles.
const FORBIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u

// Characters that take no space or show as a blank, for example a variation selector or the braille
// blank, and four more that draw nothing. An emoji may need one, so they are allowed in a name and left out of the comparison.
const UNSEEN = /[\p{Default_Ignorable_Code_Point}\u2800\u{1d159}\u{13441}\u{13442}\u{16fe4}]/gu

const ID = /^p_[a-z2-7]{12}$/

export type NameResult = { ok: true; name: string } | { ok: false; message: string }

export function isProfileId(value: string): boolean {
  return ID.test(value)
}

/** The form in which two names are compared. Used for uniqueness and for lookups by name. */
export function nameKey(name: string): string {
  // The small form of a letter with an accent can be two characters that make up one, so it is composed again.
  return name.replace(UNSEEN, '').normalize('NFKC').toLowerCase().normalize('NFKC')
}

/** Returns the name as it is stored, or the reason it is refused. */
export function parseName(input: string): NameResult {
  const name = input.trim().normalize('NFC')
  if (name === '') return { ok: false, message: 'The name is empty. Enter a name.' }
  if ([...name].length > MAX_LENGTH) {
    return { ok: false, message: `The name is too long. Use ${MAX_LENGTH} characters or fewer.` }
  }
  if (FORBIDDEN.test(name) || !name.isWellFormed()) {
    return { ok: false, message: 'The name has an invisible or control character. Remove it and try again.' }
  }
  if (nameKey(name).trim() === '') {
    return { ok: false, message: 'The name has no visible character. Enter a name.' }
  }
  // A name shaped like an id could stand for two profiles in a lookup.
  if (isProfileId(nameKey(name))) {
    return { ok: false, message: 'The name looks like a profile id. Choose another name.' }
  }
  return { ok: true, name }
}
