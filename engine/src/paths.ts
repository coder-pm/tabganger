import { homedir } from 'node:os'
import { isAbsolute, join, relative, sep } from 'node:path'

export interface DataPaths {
  dataDir: string
  managedMarker: string
  lockFile: string
  pidFile: string
  profilesFile: string
  /** Holds a new list until it is renamed to `profilesFile`. */
  profilesTempFile: string
  profilesDir: string
  browsersDir: string
  tmpDir: string
  /** Copies of uploaded files, each in a folder of its own. */
  uploadsDir: string
  tokenFile: string
  /** What was done, for the user to read. */
  activityFile: string
  /** The part before it. */
  oldActivityFile: string
}

export function dataPaths(dataDir: string): DataPaths {
  return {
    dataDir,
    managedMarker: join(dataDir, 'managed'),
    lockFile: join(dataDir, 'engine.lock.db'),
    pidFile: join(dataDir, 'engine.pid'),
    profilesFile: join(dataDir, 'profiles.json'),
    profilesTempFile: join(dataDir, 'profiles.json.tmp'),
    profilesDir: join(dataDir, 'profiles'),
    browsersDir: join(dataDir, 'browsers'),
    tmpDir: join(dataDir, 'tmp'),
    uploadsDir: join(dataDir, 'tmp', 'uploads'),
    tokenFile: join(dataDir, 'api-token'),
    activityFile: join(dataDir, 'activity.log'),
    oldActivityFile: join(dataDir, 'activity.log.1'),
  }
}

export function defaultDataDir(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  if (platform !== 'linux') return join(home, 'Library', 'Application Support', 'Tabganger')
  const { XDG_DATA_HOME: data = '' } = env
  return join(isAbsolute(data) ? data : join(home, '.local', 'share'), 'tabganger')
}

export function defaultDownloadsDir(): string {
  return join(homedir(), 'Downloads')
}

export function defaultCaptureDir(): string {
  return join(homedir(), 'Pictures', 'Tabganger')
}

/**
 * Where Chromium keeps the caches of a profile folder inside the platform's application data folder.
 * The engine moves the caches into the profile folder, but Chromium still creates this folder.
 * Null when the profile folder is somewhere else.
 */
export function outsideCacheFolder(profileFolder: string): string | null {
  const home = homedir()
  const [data, cache] =
    process.platform === 'darwin'
      ? [join(home, 'Library', 'Application Support'), join(home, 'Library', 'Caches')]
      : [process.env.XDG_CONFIG_HOME || join(home, '.config'), process.env.XDG_CACHE_HOME || join(home, '.cache')]
  const inside = relative(data, profileFolder)
  if (inside === '' || isAbsolute(inside) || inside.split(sep)[0] === '..') return null
  return join(cache, inside)
}
