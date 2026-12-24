// A real engine process on a computer that sleeps for an hour at SIGUSR2: the time of day goes on and
// the timers do not. Prints "slept" to stderr afterwards.
import { runEngine } from '../../src/run.ts'

let slept = 0
process.on('SIGUSR2', () => {
  slept += 60 * 60_000
  process.stderr.write('slept\n')
})
runEngine(process.argv.slice(2), { now: () => Date.now() + slept })
