import assert from 'node:assert/strict'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { onCleanup, tempDir } from '../helpers/cleanup.ts'
import { EngineProcess } from '../helpers/engine-process.ts'
import { BROWSERS_DIR, SANDBOX } from '../helpers/environment.ts'
import { waitFor } from '../helpers/wait.ts'
import { startSite } from '../site/server.ts'

for (const DEBUG of ['*', 'pw:*']) {
  test(`DEBUG=${DEBUG} puts no page address and no cookie into the log`, async (t) => {
    const site = await startSite()
    onCleanup(t, () => site.close())
    const root = tempDir(t)
    const keyLog = join(root, 'keys')
    mkdirSync(join(root, 't'))
    const engine = new EngineProcess(t, {
      script: join(import.meta.dirname, '../helpers/visiting-engine.ts'),
      args: [
        ...['--standalone', '--data-dir', join(root, 'data'), '--browsers-dir', BROWSERS_DIR],
        ...(SANDBOX ? [] : ['--no-browser-sandbox']),
      ],
      env: {
        DEBUG,
        SSLKEYLOGFILE: keyLog,
        TMPDIR: join(root, 't'),
        TEST_VISIT_URL: `${site.url}/private?cookie=secret-cookie&q=secret-address`,
      },
    })
    await engine.state()
    assert.ok((await engine.command({ type: 'profile.open', id: '2', profileId: await engine.create('work') })).ok)
    await waitFor('the visit', () => engine.stderr.includes('visited\n'))
    engine.child.kill('SIGTERM')
    assert.deepEqual(await engine.exited, { code: 0, signal: null })
    assert.doesNotMatch(engine.stderr, /secret-cookie|secret-address|pw:/)
    assert.equal(existsSync(keyLog), false)
  })
}
