import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

// Task ab5b24bd (live wake canary 71dff89c, 2026-11-21). `task-create --status ready` without
// acceptanceCriteria printed its refusal and then hung for 16 minutes on PostgreSQL: the error path
// left the database pool open, and the CLI only set process.exitCode. A refused command must exit
// promptly and non-zero whatever its error path leaves open.
const repoRoot = new URL('..', import.meta.url).pathname
const EXIT_BOUND_MS = 15_000

function runCli(args: string[], env: Record<string, string>, preload?: string) {
  const root = mkdtempSync(join(tmpdir(), 'codorq-cli-refusal-'))
  const started = Date.now()
  try {
    const result = spawnSync(process.execPath, [
      '--import', 'tsx', ...(preload ? ['--import', preload] : []), 'src/index.ts', ...args
    ], {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 2 * EXIT_BOUND_MS,
      env: {
        PATH: process.env.PATH ?? '', HOME: root, TMPDIR: root, CODORQ_DIR: join(root, 'codorq'), TMUX_TMPDIR: root,
        CODORQ_NOTIFY_BACKENDS: 'none', NODE_ENV: 'test', ...env
      }
    })
    return { ...result, elapsedMs: Date.now() - started }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

const refusedCreate = ['task-create', '--title', 'refused', '--status', 'ready', '--workspace', 'ws-cli-refusal']

test('a refused task-create exits non-zero promptly even with a handle left open', () => {
  // Stand-in for the PostgreSQL pool: a handle the command's error path never closes.
  const dir = mkdtempSync(join(tmpdir(), 'codorq-cli-open-handle-'))
  const preload = join(dir, 'open-handle.mjs')
  writeFileSync(preload, 'setInterval(() => {}, 1000)\n')
  try {
    const result = runCli(refusedCreate, { CODORQ_DB_ENGINE: 'sqlite' }, pathToFileURL(preload).href)
    assert.notEqual(result.signal, 'SIGTERM', `the CLI hung until the ${2 * EXIT_BOUND_MS} ms test timeout`)
    assert.equal(result.status, 1)
    assert.ok(result.elapsedMs < EXIT_BOUND_MS, `exited after ${result.elapsedMs} ms`)
    assert.match(result.stderr, /cannot move to ready without acceptanceCriteria/)
    assert.equal(result.stdout.trim(), '')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// The same exit path ends every other failing command, including those that do not close their
// context on error (task-dep-add, task-list, task-ready, task-graph, agent-register, ...).
test('other failing task commands also exit non-zero promptly with a handle left open', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codorq-cli-open-handle-'))
  const preload = join(dir, 'open-handle.mjs')
  writeFileSync(preload, 'setInterval(() => {}, 1000)\n')
  try {
    for (const args of [
      ['task-update', '--id', 'missing-task', '--status', 'in_progress'],
      ['task-dep-add', '--task', 'missing-task', '--depends-on', 'missing-parent']
    ]) {
      const result = runCli(args, { CODORQ_DB_ENGINE: 'sqlite' }, pathToFileURL(preload).href)
      assert.notEqual(result.signal, 'SIGTERM', `${args[0]} hung until the test timeout`)
      assert.equal(result.status, 1, `${args[0]} exit code`)
      assert.ok(result.elapsedMs < EXIT_BOUND_MS, `${args[0]} exited after ${result.elapsedMs} ms`)
      assert.notEqual(result.stderr.trim(), '', `${args[0]} prints why it failed`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a refused task-create on SQLite exits non-zero promptly', () => {
  const result = runCli(refusedCreate, { CODORQ_DB_ENGINE: 'sqlite' })
  assert.equal(result.status, 1)
  assert.ok(result.elapsedMs < EXIT_BOUND_MS, `exited after ${result.elapsedMs} ms`)
  assert.match(result.stderr, /cannot move to ready without acceptanceCriteria/)
})

// Needs a disposable PostgreSQL database; the CLI migrates it.
test('a refused task-create on PostgreSQL exits non-zero promptly', { skip: !process.env.CODORQ_CLI_TEST_PG_URL }, () => {
  const result = runCli(refusedCreate, { CODORQ_DB_ENGINE: 'postgres', CODORQ_PG_URL: process.env.CODORQ_CLI_TEST_PG_URL!, CODORQ_PG_SSL: 'false' })
  assert.notEqual(result.signal, 'SIGTERM', 'the CLI hung on the open PostgreSQL pool')
  assert.equal(result.status, 1)
  assert.ok(result.elapsedMs < EXIT_BOUND_MS, `exited after ${result.elapsedMs} ms`)
  assert.match(result.stderr, /cannot move to ready without acceptanceCriteria/)
})
