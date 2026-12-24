// Runs the install command and ends it when the engine is gone. The engine holds the other end of
// this process's stdin and never writes to it. The kernel closes that pipe however the engine
// ends, also after SIGKILL. The arguments are the arguments for node.
import { spawn } from 'node:child_process'

const command = spawn(process.execPath, process.argv.slice(2), {
  stdio: ['ignore', 'inherit', 'ignore'],
  // Its own process group: the command starts a second process for each download and both must end.
  detached: true,
})
command.once('error', () => process.exit(1))
command.once('exit', (code) => process.exit(code ?? 1))

function stop(): void {
  if (command.pid === undefined) return
  try {
    process.kill(-command.pid, 'SIGKILL')
  } catch {
    // The group is already gone.
  }
}
process.stdin.once('close', stop)
process.stdin.on('error', stop)
process.stdin.resume()
