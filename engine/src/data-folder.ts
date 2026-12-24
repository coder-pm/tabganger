import { lstatSync, readdirSync } from 'node:fs'
import { basename, join } from 'node:path'
import { FatalError } from './errors.ts'
import type { DataPaths } from './paths.ts'

/** Standalone mode turns approvals and the sandbox off, so it must not reach the app's logins. */
export function refuseManagedFolder(paths: DataPaths): void {
  // A link counts too, also one that points nowhere.
  if (exists(paths.managedMarker)) {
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
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new FatalError(
        'data_dir_unusable',
        `The data folder ${paths.dataDir} has a symbolic link named ${basename(path)}. The engine does not follow links there. Remove the link or choose another folder.`,
        2,
      )
    }
  }

  if (exists(paths.lockFile) || exists(paths.profilesFile)) return
  // These can be there before the first start: a token, a browser that was downloaded ahead and
  // the file the Finder leaves in every folder it shows.
  const harmless = [paths.tokenFile, tokenFile, paths.browsersDir, join(paths.dataDir, '.DS_Store')]
  if (entries.some((entry) => !harmless.includes(join(paths.dataDir, entry)))) {
    throw new FatalError(
      'data_dir_unusable',
      `The folder ${paths.dataDir} holds other files, so the engine does not use it as its data folder. Choose an empty or new folder.`,
      2,
    )
  }
}

export function dataDirUnusable(paths: DataPaths): FatalError {
  return new FatalError(
    'data_dir_unusable',
    `The engine can't use the data folder ${paths.dataDir}. Check that you own it and that the disk is not full.`,
    2,
  )
}

function exists(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined
}
