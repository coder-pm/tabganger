// Every browser that a test starts gets one more argument, with which it can resolve no name but those of this
// computer. A route of a test is not enough for that. The browser can open a connection to a host before it asks
// for the page there, and it sends requests of its own, for example for updates. A route sees neither of them.
// The argument is added in `spawn`, where every start of a browser comes by, so the engine needs no switch for it.
// NODE_OPTIONS loads this file into the Node processes that a test starts too, because an engine can be one.
import { createRequire } from 'node:module'

const OFFLINE =
  '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE localhost , EXCLUDE *.localhost , EXCLUDE 127.0.0.1 , EXCLUDE [::1]'

type Spawn = (this: unknown, command: unknown, args: unknown, ...rest: unknown[]) => unknown

// The browser library is CommonJS and calls `spawn` on this object.
const childProcess = createRequire(import.meta.url)('node:child_process') as { spawn: Spawn }
const { spawn } = childProcess
childProcess.spawn = function (command, args, ...rest) {
  // Only a browser has this argument.
  const isBrowser = Array.isArray(args) && args.some((arg) => String(arg).startsWith('--user-data-dir='))
  return spawn.call(this, command, isBrowser ? [...(args as unknown[]), OFFLINE] : args, ...rest)
}

const load = `--import=${import.meta.url}`
const before = process.env.NODE_OPTIONS ?? ''
if (!before.split(' ').includes(load)) process.env.NODE_OPTIONS = `${before} ${load}`.trim()
