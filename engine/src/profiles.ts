import {
  chmodSync,
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { rm } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { EngineError, errorFields, FatalError } from './errors.ts'
import { randomId } from './ids.ts'
import { log } from './log.ts'
import { isProfileId, nameKey, parseName } from './names.ts'
import type { DataPaths } from './paths.ts'
import { outsideCacheFolder } from './paths.ts'

export type KeychainMode = 'mock' | 'system'

/** The browser of Tabganger or the Google Chrome that is installed on the computer. */
export type BrowserKind = 'own' | 'chrome'

export interface Profile {
  id: string
  name: string
  createdAt: string
  askBeforeSubmit: boolean
  /** Whether the engine starts the browser without a window when an agent needs it. */
  headless: boolean
  /**
   * Which browser it runs in. Fixed for life: the engine never gives the folder of a profile to the other browser,
   * because an older version may not read what a newer one wrote.
   */
  browser: BrowserKind
  /** How the cookies are encrypted. Fixed for life: one mode can't read the cookies of the other. */
  keychain: KeychainMode
}

interface ProfileList {
  version: 1
  profiles: Profile[]
  /** Profiles that are gone from the list but whose folder may still be on disk. */
  deleting: string[]
}

/** A profile in the file. One that was written before there were these fields has no `headless` or no `browser`. */
type StoredProfile = Omit<Profile, 'headless' | 'browser'> & Partial<Pick<Profile, 'headless' | 'browser'>>

type StoredList = Omit<ProfileList, 'profiles'> & { profiles: StoredProfile[] }

const DEFAULT_KEYCHAIN: KeychainMode = 'mock'

/** The profile list and the profile folders. */
export class ProfileStore {
  readonly #paths: DataPaths
  #list: ProfileList

  private constructor(paths: DataPaths, list: ProfileList) {
    this.#paths = paths
    this.#list = list
  }

  /** Reads the list and finishes deletes that were interrupted. */
  static async load(paths: DataPaths): Promise<ProfileStore> {
    const list = readList(paths.profilesFile)
    mkdirSync(paths.profilesDir, { recursive: true, mode: 0o700 })
    chmodSync(paths.profilesDir, 0o700)
    const store = new ProfileStore(paths, list)
    for (const id of [...list.deleting]) {
      try {
        await store.finishDelete(id)
        log.info('interrupted delete finished', { profileId: id })
      } catch (error) {
        log.warn('interrupted delete still fails', { profileId: id, ...errorFields(error) })
      }
    }
    store.#logStrays()
    return store
  }

  all(): readonly Profile[] {
    return this.#list.profiles
  }

  /** By id first, then by name with the comparison that keeps names unique. */
  find(idOrName: string): Profile {
    const { profiles } = this.#list
    const key = nameKey(idOrName)
    const profile = profiles.find((p) => p.id === idOrName) ?? profiles.find((p) => nameKey(p.name) === key)
    if (!profile) throw profileNotFound()
    return profile
  }

  get(id: string): Profile {
    const profile = this.#list.profiles.find((p) => p.id === id)
    if (!profile) throw profileNotFound()
    return profile
  }

  /** Returns the name as it would be stored. Throws when it is not allowed or taken. */
  checkName(input: string, ownId?: string): string {
    const parsed = parseName(input)
    if (!parsed.ok) throw new EngineError('name_invalid', parsed.message)
    const key = nameKey(parsed.name)
    if (this.#list.profiles.some((p) => p.id !== ownId && nameKey(p.name) === key)) {
      throw new EngineError('name_taken', 'Another profile already has this name. Choose another name.')
    }
    return parsed.name
  }

  create(name: string, browser: BrowserKind = 'own'): Profile {
    const profile: Profile = {
      id: randomId('p'),
      name: this.checkName(name),
      createdAt: new Date().toISOString(),
      askBeforeSubmit: true,
      headless: false,
      browser,
      // With the keychain of the system, Chrome would use the item of the user's own Chrome.
      keychain: browser === 'chrome' ? 'mock' : DEFAULT_KEYCHAIN,
    }
    this.#save({ ...this.#list, profiles: [...this.#list.profiles, profile] })
    return profile
  }

  rename(id: string, name: string): Profile {
    return this.#replace({ ...this.get(id), name: this.checkName(name, id) })
  }

  setAskBeforeSubmit(id: string, askBeforeSubmit: boolean): Profile {
    return this.#replace({ ...this.get(id), askBeforeSubmit })
  }

  setHeadless(id: string, headless: boolean): Profile {
    return this.#replace({ ...this.get(id), headless })
  }

  /** Makes sure the browser's folder for this profile exists and returns its path. */
  ensureFolder(id: string): string {
    const folder = this.folder(this.get(id).id)
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    return folder
  }

  folder(id: string): string {
    const folder = resolve(this.#paths.profilesDir, id)
    if (!isProfileId(id) || dirname(folder) !== resolve(this.#paths.profilesDir)) {
      throw new Error('not a profile folder')
    }
    return folder
  }

  /**
   * First half of a delete. The profile leaves the list and its id is noted in the same write, so
   * a crash before the folder is gone can't leave logins on disk that nothing would ever remove.
   */
  startDelete(id: string): void {
    this.get(id)
    this.#save({
      ...this.#list,
      profiles: this.#list.profiles.filter((p) => p.id !== id),
      deleting: [...this.#list.deleting, id],
    })
  }

  /** Second half of a delete: removes the folder and what the browser left outside, then the note. */
  async finishDelete(id: string): Promise<void> {
    const folder = this.folder(id)
    for (const path of [folder, outsideCacheFolder(folder)]) {
      if (path) await rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
    this.#save({ ...this.#list, deleting: this.#list.deleting.filter((other) => other !== id) })
  }

  #replace(profile: Profile): Profile {
    this.#save({
      ...this.#list,
      profiles: this.#list.profiles.map((p) => (p.id === profile.id ? profile : p)),
    })
    return profile
  }

  /** Synchronous, so two changes can never overlap. Memory changes only after the disk did. */
  #save(list: ProfileList): void {
    writeFileAtomic(this.#paths.profilesFile, this.#paths.profilesTempFile, `${JSON.stringify(list, null, 2)}\n`)
    this.#list = list
  }

  #logStrays(): void {
    const known = new Set([...this.#list.profiles.map((p) => p.id), ...this.#list.deleting])
    const strays = readdirSync(this.#paths.profilesDir).filter((entry) => !known.has(entry))
    if (strays.length > 0) {
      log.warn('folders that belong to no profile were left alone', { count: strays.length })
    }
  }
}

export function profileNotFound(): EngineError {
  return new EngineError('profile_not_found', 'This profile does not exist. Check the list of profiles.')
}

/** A crash leaves the old file or the new one, never half of one. */
function writeFileAtomic(file: string, temporary: string, content: string): void {
  // A leftover or a link is removed first, so the content always goes into a new file.
  rmSync(temporary, { force: true })
  const fd = openSync(temporary, 'wx', 0o600)
  try {
    writeFileSync(fd, content)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  renameSync(temporary, file)
  const folder = openSync(dirname(file), 'r')
  try {
    fsyncSync(folder)
  } finally {
    closeSync(folder)
  }
}

function readList(file: string): ProfileList {
  let content: string
  try {
    content = readFileSync(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, profiles: [], deleting: [] }
    throw corrupt(file)
  }
  let value: unknown
  try {
    value = JSON.parse(content)
  } catch {
    throw corrupt(file)
  }
  if (!isProfileList(value)) throw corrupt(file)
  const twice = sameNames(value.profiles)
  if (twice) throw sameName(file, twice)
  return {
    ...value,
    profiles: value.profiles.map((profile) => ({ ...profile, headless: profile.headless ?? false, browser: profile.browser ?? 'own' })),
  }
}

function corrupt(file: string): FatalError {
  return new FatalError(
    'profiles_corrupt',
    `The profile list can't be read: ${file}. The engine left it as it is. Restore it from a backup or move it away to start with an empty list.`,
    2,
  )
}

function isProfileList(value: unknown): value is StoredList {
  if (typeof value !== 'object' || value === null) return false
  const list = value as Partial<Record<keyof ProfileList, unknown>>
  if (list.version !== 1 || !Array.isArray(list.profiles) || !Array.isArray(list.deleting)) return false
  if (!list.profiles.every(isProfile)) return false
  if (!list.deleting.every((id) => typeof id === 'string' && isProfileId(id))) return false
  const ids = [...list.profiles.map((p) => p.id), ...(list.deleting as string[])]
  return new Set(ids).size === ids.length
}

type Named = Pick<Profile, 'id' | 'name'>

/** The first two profiles whose names count as one. A lookup by name could not tell them apart. */
function sameNames(profiles: Named[]): [Named, Named] | null {
  const seen = new Map<string, Named>()
  for (const profile of profiles) {
    const other = seen.get(nameKey(profile.name))
    if (other !== undefined) return [other, profile]
    seen.set(nameKey(profile.name), profile)
  }
  return null
}

/** With the ids, because the two names can look the same. */
function sameName(file: string, [one, other]: [Named, Named]): FatalError {
  return new FatalError(
    'profiles_corrupt',
    `Two profiles in the list have names that count as the same: "${one.name}" (${one.id}) and "${other.name}" (${other.id}). The engine left ${file} as it is. Give one of them another name in that file or restore it from a backup.`,
    2,
  )
}

function isProfile(value: unknown): value is StoredProfile {
  if (typeof value !== 'object' || value === null) return false
  const p = value as Partial<Record<keyof Profile, unknown>>
  return (
    typeof p.id === 'string' &&
    isProfileId(p.id) &&
    typeof p.name === 'string' &&
    isStoredName(p.name) &&
    typeof p.createdAt === 'string' &&
    isStoredDate(p.createdAt) &&
    typeof p.askBeforeSubmit === 'boolean' &&
    (p.headless === undefined || typeof p.headless === 'boolean') &&
    (p.browser === undefined || p.browser === 'own' || p.browser === 'chrome') &&
    (p.keychain === 'mock' || (p.keychain === 'system' && p.browser !== 'chrome'))
  )
}

/** The file can be edited by hand, so a name in it has to pass the rules of a new name. */
function isStoredName(name: string): boolean {
  const parsed = parseName(name)
  return parsed.ok && parsed.name === name
}

/** The one format the engine writes. Date.parse alone takes almost any text with a number in it. */
function isStoredDate(text: string): boolean {
  const date = new Date(text)
  return !Number.isNaN(date.getTime()) && date.toISOString() === text
}
