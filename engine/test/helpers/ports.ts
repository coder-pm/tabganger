import { randomInt } from 'node:crypto'
import { createServer } from 'node:net'

const BLOCK = 100
// Below the range from which systems hand out free ports.
const [FIRST, LAST] = [20_000, 32_000]

const first = await reserveBlock()
let picked = 0

/**
 * A free port for an engine process. Test files run at the same time, so each of them has a block of
 * ports of its own. It holds the first port of the block for as long as it runs.
 */
export function pickPort(): number {
  picked = (picked % (BLOCK - 1)) + 1
  return first + picked
}

async function reserveBlock(): Promise<number> {
  for (;;) {
    const port = randomInt(FIRST / BLOCK, LAST / BLOCK) * BLOCK
    const server = createServer().unref()
    const free = await new Promise<boolean>((resolve) => {
      server.once('error', () => resolve(false))
      server.listen(port, '127.0.0.1', () => resolve(true))
    })
    if (free) return port
  }
}
