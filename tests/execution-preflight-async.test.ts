import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ExecutionPreflightCache,
  runClaudeMcpDiscovery,
  runExecutionPreflight,
  runPreflightCommand,
  type ExecutionPreflightResult
} from '../src/execution/preflight.js'

const RESULT: ExecutionPreflightResult[] = [{
  family: 'system',
  overall: 'pass',
  checks: [],
  checkedAt: '2026-07-26T00:00:00.000Z'
}]

test('preflight cache returns immediately and deduplicates an in-flight refresh', async () => {
  let calls = 0
  let resolveLoader: (value: ExecutionPreflightResult[]) => void = () => {}
  const loader = new Promise<ExecutionPreflightResult[]>((resolve) => { resolveLoader = resolve })
  const cache = new ExecutionPreflightCache(() => {
    calls += 1
    return loader
  })

  const startedAt = performance.now()
  const first = cache.getSnapshot()
  const second = cache.getSnapshot()

  assert.ok(performance.now() - startedAt < 50)
  assert.deepEqual(first.results, [])
  assert.equal(first.refreshing, true)
  assert.equal(second.refreshing, true)
  assert.equal(calls, 0)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(calls, 1)

  resolveLoader(RESULT)
  await cache.refresh()
  assert.deepEqual(cache.getSnapshot().results, RESULT)
  assert.equal(calls, 1)
})

test('preflight cache keeps the last-known result when a refresh fails', async () => {
  let now = 0
  let calls = 0
  const cache = new ExecutionPreflightCache(async () => {
    calls += 1
    if (calls === 1) return RESULT
    throw new Error('probe failed')
  }, 100, () => now)

  await cache.refresh()
  now = 101
  const stale = cache.getSnapshot()
  assert.deepEqual(stale.results, RESULT)
  assert.equal(stale.refreshing, true)

  await cache.refresh()
  const failed = cache.getSnapshot()
  assert.deepEqual(failed.results, RESULT)
  assert.equal(failed.lastError, 'probe failed')
  assert.equal(failed.refreshing, false)
  assert.equal(calls, 2)
})

test('Claude MCP discovery uses a strict temporary config without Codorq', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codorq-preflight-config-test-'))
  const sourcePath = join(dir, '.mcp.json')
  writeFileSync(sourcePath, JSON.stringify({
    mcpServers: {
      codorq: { command: 'node', args: ['dist/index.js'] },
      context7: { command: 'npx', args: ['context7'] }
    }
  }))

  let temporaryConfigPath = ''
  try {
    await runClaudeMcpDiscovery(async (command, args) => {
      assert.equal(command, 'claude')
      assert.deepEqual(args.slice(0, 2), ['--strict-mcp-config', '--mcp-config'])
      temporaryConfigPath = args[2]
      assert.deepEqual(args.slice(3), ['mcp', 'list'])
      const config = JSON.parse(readFileSync(temporaryConfigPath, 'utf8'))
      assert.deepEqual(Object.keys(config.mcpServers), ['context7'])
      return { ok: true, stdout: '', stderr: '', output: '', detail: 'ok' }
    }, sourcePath)
    assert.equal(existsSync(temporaryConfigPath), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('preflight command timeout kills the entire process group', {
  skip: process.platform === 'win32'
}, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codorq-preflight-process-test-'))
  const markerPath = join(dir, 'grandchild-survived')
  const grandchild = `setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(markerPath)}, 'alive'), 600); setInterval(() => {}, 1000)`
  const parent = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}], { stdio: ['ignore', 'inherit', 'inherit'] }); setInterval(() => {}, 1000)`

  try {
    const startedAt = performance.now()
    const result = await runPreflightCommand(process.execPath, ['-e', parent], 100)
    const elapsed = performance.now() - startedAt

    assert.equal(result.ok, false)
    assert.match(result.detail, /timed out after 100ms/)
    assert.ok(elapsed < 1500, `timeout returned after ${elapsed}ms`)
    await new Promise((resolve) => setTimeout(resolve, 750))
    assert.equal(existsSync(markerPath), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an optional agent family with no binary installed never reports overall fail', async () => {
  const originalPath = process.env.PATH
  process.env.PATH = ''
  try {
    const commandRunner = async () => ({ ok: false, stdout: '', stderr: '', output: '', detail: 'not invoked' })
    const results = await runExecutionPreflight({ commandRunner, homeDir: mkdtempSync(join(tmpdir(), 'codorq-preflight-home-')) })

    for (const family of ['codex', 'claude', 'antigravity', 'opencode'] as const) {
      const result = results.find((r) => r.family === family)
      assert.ok(result, `${family} preflight result must exist`)
      assert.notEqual(result!.overall, 'fail', `${family} with no binary installed must not report overall fail`)
      const binaryCheck = result!.checks.find((c) => c.key === 'binary')
      assert.ok(binaryCheck, `${family} must report a binary check`)
      assert.match(binaryCheck!.detail, /disabled_optional/, `${family} missing-binary detail should name it optional`)
    }
  } finally {
    process.env.PATH = originalPath
  }
})
