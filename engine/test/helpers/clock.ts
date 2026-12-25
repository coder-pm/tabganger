// Loaded before the engine: from the moment when the file in TEST_CLOCK_FILE is there, the time of day is
// an hour later, as after a sleep of the computer. A signal would not do on every system.
import { existsSync } from 'node:fs'

const file = process.env.TEST_CLOCK_FILE ?? ''
const now = Date.now
Date.now = () => now() + (existsSync(file) ? 3_600_000 : 0)
