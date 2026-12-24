// Starts the engine like src/main.ts does, with limits a test can shorten. The first argument is
// the JSON of the overrides, the rest are the engine's own arguments. The shipped entry point has
// no such switch, so nobody can turn off a limit or the browser sandbox of a real engine this way.
import type { RunOverrides } from '../../src/run.ts'
import { runEngine } from '../../src/run.ts'

const [overrides = '{}', ...argv] = process.argv.slice(2)
runEngine(argv, JSON.parse(overrides) as RunOverrides)
