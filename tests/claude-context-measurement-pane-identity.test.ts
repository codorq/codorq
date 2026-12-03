import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = fileURLToPath(new URL('../', import.meta.url))

type PaneAnswer = { ok: boolean, agentId?: string, sessionId?: string, evidence?: string[], reason?: string } | 'fail'

// A /clear rotates the Claude hook session id while presence keeps the agent recorded under the
// session that registered it (task fe0ead6a). These runs drive the installed Stop-hook sampler with
// a faithful CLI double that records every subprocess call.
function runClaudeStop(options: { pane?: PaneAnswer, stateAgentId?: string, tmuxPane?: string, family?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'codorq-claude-context-'))
  try {
    for (const dir of ['scripts', 'dist', 'state', 'logs']) mkdirSync(join(root, dir), { recursive: true })
    copyFileSync(join(repo, 'scripts/context-measurement-heartbeat.mjs'), join(root, 'scripts/context-measurement-heartbeat.mjs'))
    cpSync(join(repo, 'scripts/lib'), join(root, 'scripts/lib'), { recursive: true })
    if (options.stateAgentId) {
      writeFileSync(join(root, 'state', 'claude-sess-new.json'), JSON.stringify({ agentId: options.stateAgentId, sessionId: 'sess-new' }))
    }
    const pane = options.pane ?? { ok: true, agentId: 'claude-live', sessionId: 'sess-new', evidence: ['runtime_session.primaryPaneId'] }
    writeFileSync(join(root, 'dist/index.js'), `
const fs = require('node:fs')
const args = process.argv.slice(2)
fs.appendFileSync(process.env.TEST_CALLS, JSON.stringify(args) + '\\n')
if (args[0] === 'pane-agent-resolve') {
  const answer = ${JSON.stringify(pane)}
  if (answer === 'fail') process.exit(1)
  console.log(JSON.stringify(answer))
} else console.log(JSON.stringify({ ok: true, sent: true, status: 'measured' }))
`)
    const transcript = join(root, 'transcript.jsonl')
    writeFileSync(transcript, '')
    const result = spawnSync(process.execPath, [join(root, 'scripts/context-measurement-heartbeat.mjs'), '--agent', options.family ?? 'claude'], {
      encoding: 'utf8',
      timeout: 20000,
      input: JSON.stringify({ session_id: 'sess-new', transcript_path: transcript, hook_event_name: 'Stop' }),
      env: {
        ...process.env,
        TMUX_PANE: options.tmuxPane ?? '%900001',
        CODORQ_AGENT_ID: '',
        CODORQ_SESSION_ID: '',
        CODORQ_CHANNEL_STATE_DIR: join(root, 'state'),
        CODORQ_CAPTURE_LOG_DIR: join(root, 'logs'),
        TEST_CALLS: join(root, 'calls.jsonl')
      }
    })
    assert.equal(result.status, 0, result.stderr)
    const logs = readdirSync(join(root, 'logs')).flatMap(file => readFileSync(join(root, 'logs', file), 'utf8').trim().split('\n').map(line => JSON.parse(line)))
    let calls: string[][] = []
    try { calls = readFileSync(join(root, 'calls.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)) } catch { /* no subprocess ran */ }
    return { logs, calls }
  } finally { rmSync(root, { recursive: true, force: true }) }
}

const measureCall = (calls: string[][]) => calls.find(args => args[0] === 'measure-context')

test('after a /clear the Stop hook attributes the sample to the pane agent whose runtime session is its own', () => {
  const { logs, calls } = runClaudeStop()
  const resolve = calls.find(args => args[0] === 'pane-agent-resolve')!
  assert.deepEqual(resolve, ['pane-agent-resolve', '--family', 'claude', '--tmux-pane', '%900001'])
  const measure = measureCall(calls)!
  assert.equal(measure[measure.indexOf('--session-id') + 1], 'sess-new')
  assert.equal(measure[measure.indexOf('--agent-id') + 1], 'claude-live')
  assert.equal(measure[measure.indexOf('--family') + 1], 'claude')
  assert.deepEqual(logs.map(log => log.status), ['pane_identity'])
})

test('a pane still bound to the pre-clear runtime session is refused, not sampled', () => {
  const { logs, calls } = runClaudeStop({ pane: { ok: true, agentId: 'claude-live', sessionId: 'sess-old', evidence: ['runtime_session.primaryPaneId'] } })
  assert.equal(measureCall(calls), undefined)
  assert.equal(logs[0].status, 'identity_mismatch')
  assert.equal(logs[0].reason, 'pane_session_conflict')
  assert.equal(logs[0].resolvedSessionId, 'sess-old')
})

test('pane evidence without a runtime session is refused', () => {
  const { logs, calls } = runClaudeStop({ pane: { ok: true, agentId: 'claude-live', sessionId: 'sess-new', evidence: ['terminal_binding.tmuxPaneId'] } })
  assert.equal(measureCall(calls), undefined)
  assert.equal(logs[0].reason, 'pane_not_runtime_session_backed')
})

for (const [name, pane, reason] of [
  ['unresolved pane', { ok: false, reason: 'no_matching_pane_evidence' }, 'no_matching_pane_evidence'],
  ['failed resolver', 'fail', 'pane_resolution_incomplete']
] as const) test(`${name} records missing identity without a sample`, () => {
  const { logs, calls } = runClaudeStop({ pane })
  assert.equal(measureCall(calls), undefined)
  assert.equal(logs[0].status, 'missing_identity')
  assert.equal(logs[0].reason, reason)
})

test('a channel-state record for the hook session still wins and the pane is never consulted', () => {
  const { logs, calls } = runClaudeStop({ stateAgentId: 'claude-recorded' })
  assert.equal(calls.some(args => args[0] === 'pane-agent-resolve'), false)
  const measure = measureCall(calls)!
  assert.equal(measure[measure.indexOf('--agent-id') + 1], 'claude-recorded')
  assert.equal(logs.length, 0)
})

test('without a tmux pane the hook stays a silent no-op', () => {
  const { logs, calls } = runClaudeStop({ tmuxPane: '' })
  assert.equal(calls.length, 0)
  assert.equal(logs.length, 0)
})

test('other non-Codex families keep the record-only identity flow', () => {
  const { logs, calls } = runClaudeStop({ family: 'antigravity' })
  assert.equal(calls.length, 0)
  assert.equal(logs.length, 0)
})
