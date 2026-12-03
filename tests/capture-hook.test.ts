import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  buildLifecycleCaptureArgs,
  classifyCliStderr,
  parseMaybeJson,
  writeCaptureLog
} from '../scripts/lib/capture-hook.mjs'

test('buildLifecycleCaptureArgs targets lifecycle-capture with structured context', () => {
  const args = buildLifecycleCaptureArgs({
    distEntry: '/repo/dist/index.js',
    trigger: 'pre_compact',
    workspaceId: 'codorq-runtime',
    sessionId: 'sess-123',
    projectPath: '/repo',
    family: 'claude',
    agentId: 'claude-runtime-1',
    note: 'structured capture',
    tags: ['precompact', 'auto'],
    autoDigest: true
  })

  assert.deepEqual(args.slice(0, 4), ['/repo/dist/index.js', 'lifecycle-capture', '--trigger', 'pre_compact'])
  assert.ok(args.includes('--workspace'))
  assert.ok(args.includes('codorq-runtime'))
  assert.ok(args.includes('--session'))
  assert.ok(args.includes('sess-123'))
  assert.ok(args.includes('--agent-id'))
  assert.ok(args.includes('claude-runtime-1'))
  assert.ok(args.includes('--auto-digest'))
  assert.equal(args.filter((arg) => arg === '--tag').length, 2)
})

test('writeCaptureLog writes JSONL failure records with hook evidence', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codorq-capture-log-'))
  try {
    writeCaptureLog({
      ok: false,
      trigger: 'pre_compact',
      agent: 'claude',
      workspaceId: 'codorq-runtime',
      sessionId: 'sess-123',
      exitCode: 1,
      stderr: 'boom'
    }, dir)

    const file = join(dir, `${new Date().toISOString().slice(0, 10)}.jsonl`)
    const line = readFileSync(file, 'utf-8').trim()
    const parsed = parseMaybeJson(line)
    assert.equal(parsed?.ok, false)
    assert.equal(parsed?.trigger, 'pre_compact')
    assert.equal(parsed?.agent, 'claude')
    assert.equal(parsed?.workspaceId, 'codorq-runtime')
    assert.equal(parsed?.sessionId, 'sess-123')
    assert.equal(parsed?.exitCode, 1)
    assert.equal(parsed?.stderr, 'boom')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('classifyCliStderr names known CLI startup failures without echoing their text', () => {
  const cases: Array<[string | undefined, Record<string, string>]> = [
    [undefined, { failureClass: 'no_stderr' }],
    ['  \n', { failureClass: 'no_stderr' }],
    ['Error: Postgres at db.internal:5432 (database "x", ssl=require) does not support SSL connections.', { failureClass: 'postgres_ssl_unsupported' }],
    ['Error: The server does not support SSL connections', { failureClass: 'postgres_ssl_unsupported' }],
    ['Error: Cannot reach Postgres at h:1 (database "x", ssl=false): the host is unreachable (EHOSTUNREACH). Configure', { failureClass: 'postgres_unreachable', code: 'EHOSTUNREACH' }],
    ['Error: Cannot reach Postgres at h:1 (database "x", ssl=false): odd (EWHATEVER). Configure', { failureClass: 'postgres_unreachable' }],
    ['error: password authentication failed for user "someone"', { failureClass: 'postgres_auth_failed' }],
    ['error: role "someone" does not exist', { failureClass: 'postgres_auth_failed' }],
    ['error: database "private_db" does not exist', { failureClass: 'postgres_database_missing' }],
    ["Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'pg' imported from /secret/path", { failureClass: 'module_missing' }],
    ['Error: The module /secret/path/better_sqlite3.node was compiled against a different Node.js version using NODE_MODULE_VERSION 141.', { failureClass: 'native_module_abi_mismatch' }],
    ['TypeError: something else at /secret/path:1:2', { failureClass: 'unclassified' }]
  ]
  for (const [stderr, expected] of cases) {
    const classified = classifyCliStderr(stderr)
    assert.deepEqual(classified, expected, String(stderr))
    assert.doesNotMatch(JSON.stringify(classified), /db\.internal|someone|private_db|secret/)
  }
})
