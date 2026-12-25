// Values that the engine has too. The client can't import them, so a test compares both sides.
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'

export const DEFAULT_PORT = 7717
export const MIN_TOKEN_LENGTH = 32

/** Where the engine keeps its data on this computer when it is not told otherwise. */
export function defaultDataDir(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  if (platform !== 'linux') return join(home, 'Library', 'Application Support', 'Tabganger')
  const { XDG_DATA_HOME: data = '' } = env
  return join(isAbsolute(data) ? data : join(home, '.local', 'share'), 'tabganger')
}

export function tokenFileIn(dataDir: string): string {
  return join(dataDir, 'api-token')
}
