// Runs the test site by itself, for a person who tries an agent on its forum.
import { startSite } from './server.ts'

/** Not the port of the engine and not one that the tests pick. */
const PORT = 7727

try {
  const { url } = await startSite(PORT)
  console.log(`The test forum: ${url}/forum\nIt forgets the replies when it stops. Press Ctrl+C to stop it.`)
} catch (error) {
  console.error(`The test site can't listen on port ${PORT} (${(error as NodeJS.ErrnoException).code}). Stop the program that uses it.`)
  process.exitCode = 1
}
