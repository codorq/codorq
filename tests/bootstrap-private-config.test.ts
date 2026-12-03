import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { loadConfig } from '../src/config.js'
import { activatePrivateRuntimePermissions, ensurePrivateFile } from '../src/runtime/file-permissions.js'

test('identity configuration avoids unrelated chmod, while startup migration still repairs legacy state', { skip: process.platform === 'win32' }, (t) => {
  const root = fs.mkdtempSync(join(tmpdir(), 'codorq-bootstrap-private-'))
  const legacy = join(root, 'channel-inbox', 'state', 'peer.offsets.json')
  fs.mkdirSync(join(root, 'channel-inbox', 'state'), { recursive: true })
  fs.writeFileSync(legacy, '{}')
  fs.chmodSync(legacy, 0o644)
  const oldDir = process.env.CODORQ_DIR
  const oldUmask = process.umask()
  const chmod = fs.chmodSync
  const denied = Object.assign(new Error('unrelated write denied'), { code: 'EPERM' })
  t.mock.method(fs, 'chmodSync', (...args: Parameters<typeof fs.chmodSync>) => {
    if (String(args[0]) === legacy) throw denied
    return chmod(...args)
  })
  syncBuiltinESMExports()
  try {
    process.env.CODORQ_DIR = root
    process.umask(0o022)
    assert.equal(loadConfig({ migratePrivateState: false }).dataDir, root)
    assert.equal(process.umask(), 0o077)
    assert.equal(fs.statSync(legacy).mode & 0o777, 0o644)
    // An owned target still fails visibly, as does the full migration.
    assert.throws(() => ensurePrivateFile(legacy), e => e === denied)
    assert.throws(() => loadConfig(), e => e === denied)
    t.mock.restoreAll()
    syncBuiltinESMExports()
    activatePrivateRuntimePermissions(root)
    assert.equal(fs.statSync(legacy).mode & 0o777, 0o600, 'a failed migration remains retryable')
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
    process.umask(oldUmask)
    if (oldDir === undefined) delete process.env.CODORQ_DIR
    else process.env.CODORQ_DIR = oldDir
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('identity configuration does not create a data directory', () => {
  const root = fs.mkdtempSync(join(tmpdir(), 'codorq-bootstrap-absent-'))
  const missing = join(root, 'missing')
  const oldDir = process.env.CODORQ_DIR
  const oldUmask = process.umask()
  try {
    process.env.CODORQ_DIR = missing
    loadConfig({ migratePrivateState: false })
    assert.equal(fs.existsSync(missing), false)
  } finally {
    process.umask(oldUmask)
    if (oldDir === undefined) delete process.env.CODORQ_DIR
    else process.env.CODORQ_DIR = oldDir
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('CLI bootstrap reaches ancestry refusal without repairing peer state or initializing auxiliary files', () => {
  const root = fs.mkdtempSync(join(tmpdir(), 'codorq-bootstrap-cli-private-'))
  const legacy = join(root, 'channel-inbox', 'state', 'peer.offsets.json')
  const preload = join(root, 'restricted.mjs')
  fs.mkdirSync(join(root, 'channel-inbox', 'state'), { recursive: true })
  fs.writeFileSync(legacy, '{}')
  fs.chmodSync(legacy, 0o644)
  fs.writeFileSync(preload, `
    import fs from 'node:fs'
    import childProcess from 'node:child_process'
    import { syncBuiltinESMExports } from 'node:module'
    const root = ${JSON.stringify(root)}
    for (const operation of ['chmodSync', 'mkdirSync', 'writeFileSync', 'appendFileSync']) {
      const original = fs[operation]
      fs[operation] = (path, ...args) => {
        if (String(path).startsWith(root)) throw Object.assign(new Error('restricted write: ' + path), { code: 'EPERM' })
        return original(path, ...args)
      }
    }
    childProcess.spawnSync = (command) => command === 'tmux'
      ? { status: 0, stdout: '%7101\\t71010\\tprivate\\t1\\t0\\n' }
      : { status: 1, stdout: '', stderr: 'process inspection denied' }
    syncBuiltinESMExports()
  `)
  try {
    const result = spawnSync(process.execPath, ['--import', 'tsx', '--import', preload, 'src/index.ts', 'codex-bootstrap', '--workspace', 'private'], {
      env: { ...process.env, CODORQ_DIR: root, CODORQ_DB_ENGINE: 'postgres', CODORQ_EVENTS_ENABLED: 'true', CODORQ_EVENTS_DIR: join(root, 'events'), CODORQ_LOGGING_ENABLED: 'true', CODORQ_LOGGING_DIR: join(root, 'logs'), CODORQ_RETENTION_POLICY: 'ttl' },
      encoding: 'utf8', timeout: 15000
    })
    assert.equal(result.status, 1, result.stderr)
    assert.equal(JSON.parse(result.stdout).reason, 'process_table_unavailable')
    assert.doesNotMatch(result.stderr, /restricted write|file-mode-tightened/)
    assert.equal(fs.statSync(legacy).mode & 0o777, 0o644)
    assert.deepEqual(fs.readdirSync(root).sort(), ['channel-inbox', 'restricted.mjs'])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
