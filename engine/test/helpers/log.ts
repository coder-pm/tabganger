import type { TestContext } from 'node:test'

/** Everything the engine in this process logs from here on. */
export function captureLog(t: TestContext): () => string {
  let text = ''
  t.mock.method(process.stderr, 'write', (chunk: string) => {
    text += chunk
    return true
  })
  return () => text
}
