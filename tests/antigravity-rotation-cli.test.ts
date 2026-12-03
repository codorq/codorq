import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import pg from 'pg'

// Task 8dca9687. The agent-register CLI the presence stage runs passed only pane coordinates. On
// PostgreSQL, coordinates miss a pane binding that is minutes old, so a new Antigravity
// conversation in the same client fell through to the identity guard and was refused as a second
// live transport. A declared rotation now names the pane, and registration keeps the identity after
// proving the pane still runs the incumbent's process. This drives the real CLI against a real
// `agy` process.
const repo = fileURLToPath(new URL('..', import.meta.url))
const PANE = '%900811'
const PG_URL = process.env.CODORQ_CLI_TEST_PG_URL

interface Engine {
  env: NodeJS.ProcessEnv
  query(sql: string, values: unknown[]): Promise<Array<Record<string, unknown>>>
  close(): Promise<void>
}

function sqliteEngine(root: string): Engine {
  return {
    env: { CODORQ_DB_ENGINE: 'sqlite' },
    async query(sql, values) {
      const db = new Database(join(root, 'memory.db'))
      try {
        const statement = db.prepare(sql.replace(/\$\d+/g, '?'))
        return statement.reader ? statement.all(...values) as Array<Record<string, unknown>> : (statement.run(...values), [])
      } finally { db.close() }
    },
    async close() {}
  }
}

async function postgresEngine(url: string): Promise<Engine> {
  const schema = `codorq_test_${process.pid}_${randomUUID().replace(/-/g, '')}`
  const pool = new pg.Pool({ connectionString: url, ssl: false, max: 1 })
  await pool.query(`CREATE SCHEMA ${schema}`)
  await pool.query(`SET search_path TO ${schema}`)
  return {
    env: { CODORQ_DB_ENGINE: 'postgres', CODORQ_PG_URL: url, CODORQ_PG_SCHEMA: schema, CODORQ_PG_SSL: 'false' },
    async query(sql, values) { return (await pool.query(sql, values)).rows },
    async close() {
      try { await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`) } finally { await pool.end() }
    }
  }
}

async function rotation(engineFor: (root: string) => Promise<Engine> | Engine) {
  const root = mkdtempSync(join(tmpdir(), 'agy-rotation-cli-'))
  const bin = join(root, 'bin')
  mkdirSync(bin)
  // A live client named agy, under a pane whose root process is this test.
  symlinkSync(process.execPath, join(bin, 'agy'))
  const client = spawn(join(bin, 'agy'), ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  const tmux = join(bin, 'tmux')
  writeFileSync(tmux, `#!/bin/sh
case "$*" in
  *"#{pane_id}|#{window_index}"*) printf '%s|1|7|%s|0|tns-agy-cli\\n' '${PANE}' '${process.pid}' ;;
  *"list-panes"*"#{pane_current_command}"*"#{pane_pid}"*) printf '%s\\ttns-agy-cli\\t1\\t7\\tpane\\t/tmp\\tagy\\t%s\\t0\\n' '${PANE}' '${process.pid}' ;;
  *"#{pane_id}|#{pane_current_command}"*) printf '%s|agy\\n' '${PANE}' ;;
  *"display-message"*"#{pane_pid}"*) echo '${process.pid}' ;;
  *"display-message"*"#{socket_path}"*) echo /tmp/agy-rotation-cli.sock ;;
  *"list-sessions"*) echo $(( $(date +%s) - 60 )) ;;
  *) exit 1 ;;
esac
`)
  chmodSync(tmux, 0o755)
  const engine = await engineFor(root)
  const env: NodeJS.ProcessEnv = { ...process.env, CODORQ_DIR: root, NODE_ENV: 'test', CODORQ_NAMESPACE: 'work',
    CODORQ_LOGGING_ENABLED: 'false', CODORQ_SEMANTIC_ENABLED: 'false', CODORQ_EVENTS_ENABLED: 'false', CODORQ_NOTIFY_BACKENDS: 'none',
    CODORQ_TMUX_BIN: tmux, TMUX: '/missing-agy-rotation-cli,0,0' }
  for (const key of ['TMUX_PANE', 'CODORQ_WORKSPACE_ID', 'CODORQ_AGENT_ID', 'CODORQ_SESSION_ID', 'CODORQ_PG_URL', 'CODORQ_PG_SCHEMA']) delete env[key]
  Object.assign(env, engine.env)
  const cli = (...args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', join(repo, 'src/index.ts'), ...args], { cwd: repo, env, encoding: 'utf-8', timeout: 60000 })
  const register = (session: string, ...extra: string[]) => cli('agent-register', '--workspace', 'ws-agy', '--family', 'antigravity', '--roles', 'dev',
    '--session', session, '--primary-pane-id', PANE, '--tmux-session', 'tns-agy-cli', '--tmux-window-index', '1', ...extra)
  try {
    const workspace = cli('workspace-upsert', '--id', 'ws-agy', '--title', 'Agy', '--path', root)
    assert.equal(workspace.status, 0, workspace.stderr)
    const first = register('conversation-a')
    assert.equal(first.status, 0, first.stderr)
    const agentId = JSON.parse(first.stdout).agent.id
    // As on the panes that failed: the identity's session holds the running client, the client sat
    // idle between turns so its session row is older than the 30 s warm-start window, and the pane
    // binding's heartbeat is minutes old. Warm start then reclaims the identity by name, and the
    // identity guard refuses it because the incumbent's process is alive.
    const started = new Date(spawnSync('ps', ['-p', String(client.pid), '-o', 'lstart='], { encoding: 'utf8' }).stdout.trim()).toISOString()
    const earlier = new Date(Date.now() - 5 * 60_000).toISOString()
    await engine.query('UPDATE sessions SET pid = $1, process_start_time = $2, updated_at = $3, last_heartbeat_at = $4 WHERE id = $5', [client.pid, started, earlier, earlier, 'conversation-a'])
    await engine.query('UPDATE terminal_bindings SET created_at = $1, updated_at = $2, last_heartbeat_at = $3 WHERE agent_id = $4', [earlier, earlier, earlier, agentId])

    const next = register('conversation-b', '--session-source', 'clear', '--warm-start-from', agentId)
    assert.equal(next.status, 0, next.stdout + next.stderr)
    assert.equal(JSON.parse(next.stdout).agent.id, agentId, 'the same client keeps its identity')
    const active = await engine.query(`SELECT id FROM agent_instances WHERE workspace_id = $1 AND status = 'active'`, ['ws-agy'])
    assert.deepEqual(active.map(row => row.id), [agentId], 'no duplicate identity')
  } finally {
    client.kill()
    await engine.close()
    rmSync(root, { recursive: true, force: true })
  }
}

test('agent-register keeps the identity across an Antigravity conversation rotation on SQLite', () => rotation(sqliteEngine))

// Needs a disposable PostgreSQL database; the test creates and drops its own schema.
test('agent-register keeps the identity across an Antigravity conversation rotation on PostgreSQL', { skip: !PG_URL }, () =>
  rotation(() => postgresEngine(PG_URL!)))
