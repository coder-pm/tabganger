import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import type { ProfileView } from '../../src/protocol.ts'
import type { Site } from '../site/server.ts'
import { startSite } from '../site/server.ts'
import { onCleanup, tempDir } from '../helpers/cleanup.ts'
import { EngineProcess } from '../helpers/engine-process.ts'
import { BROWSERS_DIR, SANDBOX } from '../helpers/environment.ts'
import { startLiveEngine } from '../helpers/in-process.ts'
import { account, firstTab, logIn } from '../helpers/user.ts'
import { browsersIn, waitFor } from '../helpers/wait.ts'

async function site(t: TestContext): Promise<Site> {
  const running = await startSite()
  onCleanup(t, () => running.close())
  return running
}

test('a login survives closing the profile', async (t) => {
  const { url, posts } = await site(t)
  const engine = await startLiveEngine(t, tempDir(t))
  const profileId = await engine.create('work')
  await engine.ok({ type: 'profile.open', profileId })
  assert.equal(await account(firstTab(engine.context(profileId)), url), '/login')
  await logIn(firstTab(engine.context(profileId)), url, 'a@example.com')
  assert.equal(posts.length, 1)

  await engine.ok({ type: 'profile.close', profileId })
  await engine.ok({ type: 'profile.open', profileId })
  assert.equal(await account(firstTab(engine.context(profileId)), url), 'Signed in as a@example.com')
  assert.equal(posts.length, 1)
})

test('two profiles hold two logins at the same time and both survive a new engine', async (t) => {
  const { url } = await site(t)
  const dataDir = tempDir(t)
  const users = ['a@example.com', 'b@example.com']
  const engine = await startLiveEngine(t, dataDir)
  const ids = [await engine.create('work'), await engine.create('lab-a')]

  const read = async (from: typeof engine): Promise<string[]> => {
    await Promise.all(ids.map((profileId) => from.ok({ type: 'profile.open', profileId })))
    assert.equal(browsersIn(dataDir).length, 2)
    return Promise.all(ids.map((id) => account(firstTab(from.context(id)), url)))
  }
  const signedIn = users.map((user) => `Signed in as ${user}`)

  assert.deepEqual(await read(engine), ['/login', '/login'])
  await Promise.all(ids.map((id, n) => logIn(firstTab(engine.context(id)), url, users[n] ?? '')))
  assert.deepEqual(await read(engine), signedIn)

  assert.equal(await engine.engine.stop(), true)
  assert.equal(browsersIn(dataDir).length, 0)
  assert.deepEqual(await read(await startLiveEngine(t, dataDir)), signedIn)
})

test('a login made just before SIGTERM survives', async (t) => {
  const { url } = await site(t)
  const root = tempDir(t)
  const dataDir = join(root, 'data')
  const tmp = join(root, 't')
  mkdirSync(tmp)
  const child = new EngineProcess(t, {
    script: join(import.meta.dirname, 'login-engine.ts'),
    args: ['--standalone', '--data-dir', dataDir, '--browsers-dir', BROWSERS_DIR, ...(SANDBOX ? [] : ['--no-browser-sandbox'])],
    env: { TEST_SITE_URL: url, TMPDIR: tmp },
  })
  await child.state()
  const created = await child.command({ type: 'profiles.create', id: '1', name: 'work' })
  assert.ok(created.ok)
  const profileId = (created.result.profile as ProfileView).id
  child.send({ type: 'profile.open', id: '2', profileId })
  await waitFor(`the login, stderr: ${child.stderr}`, () => child.stderr.includes('logged in\n'))
  child.child.kill('SIGTERM')
  assert.deepEqual(await child.exited, { code: 0, signal: null })
  assert.equal(browsersIn(dataDir).length, 0)

  const engine = await startLiveEngine(t, dataDir)
  await engine.ok({ type: 'profile.open', profileId })
  assert.equal(await account(firstTab(engine.context(profileId)), url), 'Signed in as a@example.com')
})
