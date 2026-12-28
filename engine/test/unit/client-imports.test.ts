import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { test } from 'node:test'
import ts from 'typescript'

const SRC = join(import.meta.dirname, '../../src')
/** The parts of Node.js that the client uses. All of them are in Node.js 20.3. */
const MODULES = ['node:console', 'node:dns/promises', 'node:fs', 'node:http', 'node:net', 'node:os', 'node:path', 'node:util']
/** What is installed with the client. Both run on Node.js 20. */
const PACKAGES = ['@modelcontextprotocol/server', '@modelcontextprotocol/server/stdio', 'zod']

/** Follows every import, also the ones of types and with import(). Returns the files and all that is not a file. */
function walk(starts: string[], left: string[] = []): { files: string[]; others: string[] } {
  const files = new Set<string>()
  const others = new Set<string>()
  const queue = starts.map((file) => join(SRC, file))
  for (let path = queue.pop(); path !== undefined; path = queue.pop()) {
    const file = relative(SRC, path)
    if (files.has(file) || left.includes(file)) continue
    files.add(file)
    const text = readFileSync(path, 'utf8')
    const { importedFiles } = ts.preProcessFile(text)
    // One with a name that is made at run time would not be in the list.
    assert.equal(text.match(/\bimport\((?!')/g), null, file)
    for (const { fileName } of importedFiles) {
      if (fileName.startsWith('.')) queue.push(resolve(path, '..', fileName))
      else others.add(fileName)
    }
  }
  return { files: [...files].sort(), others: [...others].sort() }
}

const client = readdirSync(join(SRC, 'client'), { recursive: true, encoding: 'utf8' })
  .filter((file) => file.endsWith('.ts'))
  .map((file) => join('client', file))

test('the client imports nothing from the rest of the engine', () => {
  const { files, others } = walk(client)
  assert.deepEqual(files, [...client].sort())
  assert.deepEqual(others.filter((name) => ![...MODULES, ...PACKAGES].includes(name)), [])
})

test('no text for an agent says how to turn the questions off', () => {
  const texts = [...client.map((file) => join(SRC, file)), join(SRC, '../../docs/api.md')]
  for (const path of texts) assert.doesNotMatch(readFileSync(path, 'utf8'), /profile ask/, path)
})

test('only start loads the engine', () => {
  const { files, others } = walk(['cli/main.ts'], ['cli/start.ts'])
  assert.ok(files.includes('client/http.ts'), 'the walk follows import()')
  assert.deepEqual(files.filter((file) => !client.includes(file)), ['cli/doctor.ts', 'cli/main.ts', 'cli/mcp.ts', 'cli/visible.ts'])
  assert.deepEqual(others.filter((name) => ![...MODULES, ...PACKAGES].includes(name)), [])
})
