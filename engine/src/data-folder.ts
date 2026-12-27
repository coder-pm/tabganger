import type { Stats } from 'node:fs'
import { lstatSync, readdirSync, realpathSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { FatalError } from './errors.ts'
import type { DataPaths } from './paths.ts'
import { TEMPORARY } from './token-file.ts'

/** Standalone mode turns approvals and the sandbox off, so it must not reach the app's logins. */
export function refuseManagedFolder(paths: DataPaths): void {
  // A link counts too, also one that points nowhere.
  if (entryAt(paths.managedMarker, paths)) {
    throw new FatalError(
      'data_dir_managed',
      `The Tabganger app uses the data folder ${paths.dataDir}. Choose another one with --data-dir.`,
      2,
    )
  }
}

/**
 * The engine changes the permissions of its data folder and empties `tmp/` in it, so it takes only
 * a folder that is missing, empty or its own. Changes nothing. Must run before anything is written.
 */
export function checkDataFolder(paths: DataPaths, tokenFile = paths.tokenFile): void {
  let entries: string[]
  try {
    entries = readdirSync(paths.dataDir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw dataDirUnusable(paths)
  }

  // Writing through a link would change a file somewhere else.
  for (const path of [
    paths.profilesDir,
    paths.tmpDir,
    paths.browsersDir,
    paths.managedMarker,
    paths.pidFile,
    paths.lockFile,
    paths.profilesFile,
    paths.profilesTempFile,
    paths.activityFile,
    paths.oldActivityFile,
  ]) {
    if (entryAt(path, paths)?.isSymbolicLink()) {
      throw new FatalError(
        'data_dir_unusable',
        `The data folder ${paths.dataDir} has a symbolic link named ${basename(path)}. The engine does not follow links there. Remove the link or choose another folder.`,
        2,
      )
    }
  }

  if (entryAt(paths.lockFile, paths) || entryAt(paths.profilesFile, paths)) return
  // These can be there before the first start: a token, a browser that was downloaded ahead and
  // the file the Finder leaves in every folder it shows.
  const tokens = [paths.tokenFile, tokenFile].map(inRealFolder)
  const harmless = [...tokens, ...[paths.browsersDir, join(paths.dataDir, '.DS_Store')].map(inRealFolder)]
  // Another start that makes the token at this moment has the unfinished file beside it.
  const isBeingMade = (path: string): boolean =>
    tokens.some((token) => path.startsWith(token) && TEMPORARY.test(path.slice(token.length))) && isFile(path)
  const isForeign = (path: string): boolean => !harmless.includes(path) && !isBeingMade(path)
  if (entries.some((entry) => isForeign(inRealFolder(join(paths.dataDir, entry))))) {
    throw new FatalError(
      'data_dir_unusable',
      `The folder ${paths.dataDir} holds other files, so the engine does not use it as its data folder. Choose an empty or new folder.`,
      2,
    )
  }
}

function isFile(path: string): boolean {
  try {
    return lstatSync(path).isFile()
  } catch {
    // Gone in the meantime, as an unfinished file is a moment later.
    return true
  }
}

/** The path with the links in its folder followed. A link at its end stays one. */
function inRealFolder(path: string): string {
  try {
    return join(realpathSync(dirname(path)), basename(path))
  } catch {
    return path
  }
}

export function dataDirUnusable(paths: DataPaths): FatalError {
  return new FatalError(
    'data_dir_unusable',
    `The engine can't use the data folder ${paths.dataDir}. Check that you own it and that the disk is not full.`,
    2,
  )
}

/** Undefined when nothing is there. Fails when the system does not let the engine look, for example below a file. */
function entryAt(path: string, paths: DataPaths): Stats | undefined {
  try {
    return lstatSync(path, { throwIfNoEntry: false })
  } catch {
    throw dataDirUnusable(paths)
  }
}
