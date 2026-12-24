import { randomInt } from 'node:crypto'
import type { Server } from 'node:net'
import { createServer } from 'node:net'

const BLOCK = 100
// Below the range from which systems hand out free ports.
const [FIRST, LAST] = [20_000, 32_000]

const free = await freePorts(await reserveBlock())
let picked = 0

/**
 * A free port for an engine process. Test files run at the same time, so each of them has a block of
 * ports of its own. It holds the first port of the block for as long as it runs. A port that another
 * program uses is left out.
 */
export function pickPort(): number {
  const port = free[picked++ % free.length]
  if (port === undefined) throw new Error('every port of the block is in use')
  return port
}

async function reserveBlock(): Promise<number> {
  for (;;) {
    const port = randomInt(FIRST / BLOCK, LAST / BLOCK) * BLOCK
    // This server stays, so that no other test file takes the block.
    if (await bind(port)) return port
  }
}

async function freePorts(first: number): Promise<number[]> {
  const ports: number[] = []
  for (let port = first + 1; port < first + BLOCK; port++) {
    const server = await bind(port)
    if (!server) continue
    await new Promise((resolve) => server.close(resolve))
    ports.push(port)
  }
  return ports
}

/** Listens on the port. Returns null when that fails. */
async function bind(port: number): Promise<Server | null> {
  const server = createServer().unref()
  return new Promise((resolve) => {
    server.once('error', () => resolve(null))
    server.listen(port, '127.0.0.1', () => resolve(server))
  })
}
