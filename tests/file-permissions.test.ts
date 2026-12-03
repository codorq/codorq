import { randomUUID } from 'node:crypto'
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig } from '../src/config.js'
import {
  recordActiveChannelSocket,
  sendChannelPost,
  startChannelServer
} from '../src/channel/socket.js'
import { deliverLargePayload } from '../src/mcp/response-budget.js'
import { createMemoryEventLogger } from '../src/memory/events.js'
import { createRuntimeLogger } from '../src/runtime/logger.js'
import { startWebServer } from '../src/web/server.js'
import { activatePrivateRuntimePermissions } from '../src/runtime/file-permissions.js'

test('private-mode hardening refuses broad shared directories', {
  skip: process.platform === 'win32'
}, () => {
  assert.throws(
    () => activatePrivateRuntimePermissions(tmpdir()),
    /Refusing to apply Codorq private modes to broad directory/
  )
})

test('runtime startup creates and tightens private data, log, cache, and socket modes', {
  skip: process.platform === 'win32'
}, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-private-modes-'))
  // A runtime-owned subtree written before these modes existed. The startup sweep only walks
  // directories the runtime itself creates, so the fixture has to be one of them.
  const legacyDir = join(dataDir, 'runtime-logs')
  const legacyFile = join(legacyDir, 'loose.jsonl')
  mkdirSync(legacyDir, { mode: 0o755 })
  writeFileSync(legacyFile, 'legacy\n', { mode: 0o644 })
  chmodSync(dataDir, 0o755)
  chmodSync(legacyDir, 0o755)
  chmodSync(legacyFile, 0o644)

  const envKeys = [
    'CODORQ_DIR',
    'CODORQ_DB_ENGINE',
    'NODE_ENV',
    'CODORQ_LOCAL_DEV',
    'CODORQ_EVENTS_ENABLED',
    'CODORQ_LOGGING_ENABLED',
    'CODORQ_LOGGING_CONSOLE',
    'CODORQ_SCHEDULER_DISABLED'
  ] as const
  const originalEnv = new Map(envKeys.map((key) => [key, process.env[key]]))
  const originalUmask = process.umask()
  const originalWarn = console.warn
  const warnings: string[] = []
  let webRuntime: Awaited<ReturnType<typeof startWebServer>> | undefined
  let channelRuntime: Awaited<ReturnType<typeof startChannelServer>> | undefined

  try {
    process.env.CODORQ_DIR = dataDir
    process.env.CODORQ_DB_ENGINE = 'sqlite'
    process.env.NODE_ENV = 'test'
    process.env.CODORQ_LOCAL_DEV = 'true'
    process.env.CODORQ_EVENTS_ENABLED = 'true'
    process.env.CODORQ_LOGGING_ENABLED = 'true'
    process.env.CODORQ_LOGGING_CONSOLE = 'false'
    process.env.CODORQ_SCHEDULER_DISABLED = 'true'
    console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(' '))

    const config = loadConfig()
    webRuntime = await startWebServer({
      host: '127.0.0.1',
      port: 0,
      startIdleWakeTimer: false
    })

    createRuntimeLogger({ dir: config.logging.dir, console: false })
      .info('test', 'private-log')
    createMemoryEventLogger(config.events.dir)
      .log({ namespace: 'work', action: 'test', entity: 'permission' })
    const payload = deliverLargePayload({ ok: true }, { payload: 'private' }, {
      toolName: 'permission-test',
      cacheDir: join(dataDir, 'payload-cache'),
      budget: 1
    })

    const socketPath = join('/tmp', `cdq-test-${randomUUID()}.sock`)
    const historyDir = join(dataDir, 'channel-events')
    channelRuntime = await startChannelServer({ socketPath, persistenceDir: historyDir })
    recordActiveChannelSocket(dataDir, socketPath, 'up')
    await sendChannelPost(socketPath, {
      topic: 'workspace/private-modes/status',
      sender: 'test',
      message: 'private history'
    })
    await new Promise((resolve) => setTimeout(resolve, 25))

    assert.equal(process.umask(), 0o077)
    assert.equal(mode(dataDir), 0o700)
    assert.equal(mode(socketPath), 0o600)
    assert.equal(mode(config.dbPath), 0o600)
    for (const sidecar of [`${config.dbPath}-wal`, `${config.dbPath}-shm`]) {
      assert.ok(existsSync(sidecar), `expected live SQLite sidecar ${sidecar}`)
      assert.equal(mode(sidecar), 0o600)
    }
    const date = new Date().toISOString().slice(0, 10)
    assert.equal(mode(join(config.logging.dir, `${date}.jsonl`)), 0o600)
    assert.equal(mode(join(config.events.dir, `${date}.jsonl`)), 0o600)
    assert.equal(mode(join(historyDir, `${date}.jsonl`)), 0o600)
    assert.equal(mode(join(dataDir, 'active-channel-socket.json')), 0o600)
    assert.equal(payload.kind, 'file-ref')
    if (payload.kind === 'file-ref') assert.equal(mode(payload.cachedPath), 0o600)
    assert.ok(warnings.some((line) => line.includes(`path=${dataDir} mode=0o755->0o700`)))
    assert.ok(warnings.some((line) => line.includes(`path=${legacyDir} mode=0o755->0o700`)))
    assert.ok(warnings.some((line) => line.includes(`path=${legacyFile} mode=0o644->0o600`)))
    assertPrivateTree(dataDir, socketPath)
  } finally {
    channelRuntime?.close()
    if (webRuntime) await webRuntime.close()
    console.warn = originalWarn
    process.umask(originalUmask)
    for (const key of envKeys) {
      const value = originalEnv.get(key)
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(dataDir, { recursive: true, force: true })
  }
})

function assertPrivateTree(root: string, liveSocketPath: string): void {
  visit(root)

  function visit(path: string): void {
    const stat = lstatSync(path)
    if (stat.isSymbolicLink()) return
    assert.equal(
      stat.mode & 0o777,
      stat.isDirectory() ? 0o700 : 0o600,
      `unexpected mode for ${path}${path === liveSocketPath ? ' (live socket)' : ''}`
    )
    if (!stat.isDirectory()) return
    for (const entry of readdirSync(path)) visit(join(path, entry))
  }
}

function mode(path: string): number {
  return lstatSync(path).mode & 0o777
}

test('the startup sweep leaves agent worktrees alone and runs once per data directory', {
  skip: process.platform === 'win32'
}, () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-bounded-sweep-'))
  const originalUmask = process.umask()
  try {
    // A worktree, as src/core/service.ts creates it under the data directory: a real checkout
    // whose hook scripts must stay executable and whose files must not all look modified.
    const worktreeScripts = join(dataDir, 'worktrees', 'agent-1', 'scripts', 'hooks')
    mkdirSync(worktreeScripts, { recursive: true, mode: 0o755 })
    const hook = join(worktreeScripts, 'checkin.sh')
    writeFileSync(hook, '#!/bin/sh\n', { mode: 0o755 })
    mkdirSync(join(dataDir, 'worktrees', 'agent-1', '.git'), { recursive: true })

    // An operator source tree parked under workspaces/, and a runtime subtree that must be swept.
    const workspaceFile = join(dataDir, 'workspaces', 'ws-stage', 'README.md')
    mkdirSync(join(dataDir, 'workspaces', 'ws-stage'), { recursive: true, mode: 0o755 })
    writeFileSync(workspaceFile, 'stage\n', { mode: 0o644 })
    const runtimeFile = join(dataDir, 'events', 'work.jsonl')
    mkdirSync(join(dataDir, 'events'), { recursive: true, mode: 0o755 })
    writeFileSync(runtimeFile, '{}\n', { mode: 0o644 })
    // Defence in depth: a checkout that ends up inside a runtime-owned subtree is skipped too.
    const nestedCheckout = join(dataDir, 'logs', 'checkout')
    mkdirSync(join(nestedCheckout, '.git'), { recursive: true })
    const nestedScript = join(nestedCheckout, 'run.sh')
    writeFileSync(nestedScript, '#!/bin/sh\n', { mode: 0o755 })

    const topLevelDb = join(dataDir, 'memory.db')
    writeFileSync(topLevelDb, '', { mode: 0o644 })
    chmodSync(dataDir, 0o755)
    chmodSync(join(dataDir, 'events'), 0o755)
    chmodSync(runtimeFile, 0o644)
    chmodSync(hook, 0o755)
    chmodSync(workspaceFile, 0o644)
    chmodSync(topLevelDb, 0o644)
    chmodSync(nestedScript, 0o755)

    const first = activatePrivateRuntimePermissions(dataDir)

    assert.equal(lstatSync(hook).mode & 0o777, 0o755, 'a worktree hook script keeps its execute bits')
    assert.equal(lstatSync(workspaceFile).mode & 0o777, 0o644, 'an operator source tree is left alone')
    assert.equal(lstatSync(runtimeFile).mode & 0o777, 0o600, 'a runtime-owned file is tightened')
    assert.equal(lstatSync(join(dataDir, 'events')).mode & 0o777, 0o700, 'a runtime-owned directory is tightened')
    assert.equal(lstatSync(topLevelDb).mode & 0o777, 0o600, 'a database beside the data directory is tightened')
    assert.equal(lstatSync(nestedScript).mode & 0o777, 0o755, 'a checkout inside a runtime subtree is skipped')
    assert.equal(lstatSync(dataDir).mode & 0o777, 0o700, 'the data directory itself is tightened')
    assert.ok(first.some((change) => change.path === runtimeFile))
    assert.ok(!first.some((change) => change.path.includes(`${join('worktrees', 'agent-1')}`)))

    // Second call: loadConfig runs on every CLI invocation, so the walk must not repeat.
    writeFileSync(join(dataDir, 'events', 'later.jsonl'), '{}\n', { mode: 0o644 })
    chmodSync(join(dataDir, 'events', 'later.jsonl'), 0o644)
    assert.deepEqual(activatePrivateRuntimePermissions(dataDir), [], 'the sweep runs once per process')
  } finally {
    process.umask(originalUmask)
    rmSync(dataDir, { recursive: true, force: true })
  }
})
