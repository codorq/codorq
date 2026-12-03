import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { assertSharedRuntimeDbEngine, loadConfig } from '../src/config.js'

test('assertSharedRuntimeDbEngine allows default Postgres startup', () => {
  assert.doesNotThrow(() =>
    assertSharedRuntimeDbEngine({ dbEngine: 'postgres', entrypoint: 'npm run up' })
  )
})

test('assertSharedRuntimeDbEngine allows SQLite under NODE_ENV=test', () => {
  assert.doesNotThrow(() =>
    assertSharedRuntimeDbEngine({ dbEngine: 'sqlite', nodeEnv: 'test', entrypoint: 'npm run up' })
  )
})

test('assertSharedRuntimeDbEngine rejects SQLite outside tests even when CODORQ_LOCAL_DEV was set', () => {
  assert.throws(() =>
    assertSharedRuntimeDbEngine({ dbEngine: 'sqlite', localDev: true, entrypoint: 'npm run up' })
  )
})

test('assertSharedRuntimeDbEngine rejects shared SQLite startup with a guidance message', () => {
  assert.throws(
    () => assertSharedRuntimeDbEngine({ dbEngine: 'sqlite', entrypoint: 'npm run up' }),
    (error: unknown) => {
      assert.ok(error instanceof Error)
      assert.match(error.message, /npm run up/)
      assert.match(error.message, /CODORQ_DB_ENGINE=sqlite/)
      assert.match(error.message, /CODORQ_PG_URL/)
      assert.match(error.message, /CODORQ_LOCAL_DEV does not enable/)
      assert.match(error.message, /docs\/user\/CONFIGURATION\.md/)
      assert.match(error.message, /docs\/user\/BACKUP_AND_RESTORE\.md/)
      return true
    }
  )
})

test('loadConfig exposes localDev from CODORQ_LOCAL_DEV', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-local-dev-config-'))
  const originalLocalDev = process.env.CODORQ_LOCAL_DEV
  const originalDir = process.env.CODORQ_DIR
  try {
    process.env.CODORQ_DIR = dataDir
    process.env.CODORQ_LOCAL_DEV = '1'
    assert.equal(loadConfig().localDev, true)
    process.env.CODORQ_LOCAL_DEV = 'false'
    assert.equal(loadConfig().localDev, false)
    delete process.env.CODORQ_LOCAL_DEV
    assert.equal(loadConfig().localDev, false)
  } finally {
    if (originalLocalDev === undefined) delete process.env.CODORQ_LOCAL_DEV
    else process.env.CODORQ_LOCAL_DEV = originalLocalDev
    if (originalDir === undefined) delete process.env.CODORQ_DIR
    else process.env.CODORQ_DIR = originalDir
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('mcp, mcp-http, and web CLI commands reject SQLite outside NODE_ENV=test', async () => {
  const { spawnSync } = await import('node:child_process')
  const commands = ['mcp', 'mcp-http --port 18991', 'web --port 18992']
  for (const cmd of commands) {
    const dataDir = mkdtempSync(join(tmpdir(), 'codorq-guard-test-'))
    try {
      const res = spawnSync(`node dist/index.js ${cmd}`, {
        shell: true,
        env: {
          ...process.env,
          CODORQ_DIR: dataDir,
          CODORQ_DB_ENGINE: 'sqlite',
          NODE_ENV: 'production'
        },
        encoding: 'utf8'
      })
      assert.notEqual(res.status, 0, `Expected command '${cmd}' to fail`)
      const output = (res.stdout || '') + (res.stderr || '')
      assert.match(output, /Refusing to start .* with CODORQ_DB_ENGINE=sqlite/)
      assert.match(output, /Shared Codorq runtime requires Postgres/)
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  }
})
