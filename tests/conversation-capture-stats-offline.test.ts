import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'

// Built CLI, like direct-database-upgrades: needs `npm run build`. PostgreSQL is configured but
// points at a closed loopback port, so any database or admission attempt fails at once and no
// real server is ever reached. Stats-only must not need one; ordinary capture must still try.

const ROLLOUT = [
  { type: 'session_meta', payload: { id: 'offline-thread' } },
  { type: 'response_item', timestamp: '2026-11-07T00:00:00Z', payload: { type: 'message', role: 'user', id: 'm1', content: [{ type: 'input_text', text: 'Please count this line' }] } },
  { type: 'response_item', timestamp: '2026-11-07T00:00:01Z', payload: { type: 'message', role: 'assistant', id: 'm2', content: [{ type: 'output_text', text: 'Counted' }] } }
].map((line) => JSON.stringify(line)).join('\n') + '\n'

function capture(args: string[], dataDir: string) {
  const { TMUX: _tmux, TMUX_PANE: _pane, CODORQ_WORKSPACE_ID: _ws, CODORQ_AGENT_ID: _agent, ...inherited } = process.env
  return spawnSync(process.execPath, ['dist/index.js', 'conversation-capture', ...args], {
    env: { ...inherited, CODORQ_DIR: dataDir, CODORQ_DB_ENGINE: 'postgres', CODORQ_PG_URL: 'postgresql://127.0.0.1:1/offline', CODORQ_PG_SSL: 'false', CODORQ_LOGGING_ENABLED: 'false', CODORQ_EVENTS_ENABLED: 'false' },
    encoding: 'utf8', timeout: 20000
  })
}

test('stats-only capture counts a rollout with the database unavailable and stores nothing', () => {
  const root = mkdtempSync(join(tmpdir(), 'capture-stats-offline-'))
  const transcript = join(root, 'rollout.jsonl')
  writeFileSync(transcript, ROLLOUT)
  const dataDir = join(root, 'data')

  const result = capture(['--format', 'codex', '--stats-only', '--transcript', transcript], dataDir)
  assert.equal(result.status, 0, result.stderr)
  const report = JSON.parse(result.stdout)
  assert.equal(report.ok, true)
  assert.equal(report.stats.lines, 3)
  assert.equal(report.stats.operatorMessages, 1)
  assert.equal(report.stats.agentMessages, 1)
  assert.equal(report.stats.sessionIdFound, true)
  assert.equal(existsSync(dataDir), false, 'stats-only creates no data directory, database or file')

  const wrongFormat = capture(['--format', 'claude', '--stats-only', '--transcript', transcript], dataDir)
  assert.equal(wrongFormat.status, 0, wrongFormat.stderr)
  assert.equal(JSON.parse(wrongFormat.stdout).ok, false)
  assert.equal(existsSync(dataDir), false)
})

test('ordinary capture still needs the database and its admission', () => {
  const root = mkdtempSync(join(tmpdir(), 'capture-admitted-'))
  const transcript = join(root, 'rollout.jsonl')
  writeFileSync(transcript, ROLLOUT)
  const result = capture(['--format', 'codex', '--transcript', transcript, '--workspace', 'ws-offline', '--agent-id', 'agent-offline'], join(root, 'data'))
  assert.notEqual(result.status, 0)
  assert.doesNotMatch(result.stdout, /"ok":\s*true/)
  assert.match(result.stderr, /ECONNREFUSED|connect/i, 'the failure is the closed database port, not a capture result')
})
