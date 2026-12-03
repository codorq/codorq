import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'

type Reader = { agentId?: string; roles?: string }

function setupSandbox() {
  const root = mkdtempSync(join(tmpdir(), 'codorq-inbox-routing-'))
  const historyDir = join(root, 'history')
  const inboxDir = join(root, 'inbox')
  mkdirSync(historyDir, { recursive: true })
  mkdirSync(inboxDir, { recursive: true })
  return { root, historyDir, inboxDir }
}

function writeHistory(historyDir: string, lines: any[]) {
  writeFileSync(join(historyDir, '1.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n')
}

function poll(historyDir: string, inboxDir: string, reader: Reader, label: string): any[] {
  const outPath = join(inboxDir, `${label}.jsonl`)
  const args = [
    'scripts/channel-inbox-poller.mjs',
    '--agent', 'claude',
    '--history-dir', historyDir,
    '--out-path', outPath,
    '--cursor-path', join(inboxDir, `${label}.cursor.json`),
    '--workspace', 'ws-A',
    '--once'
  ]
  if (reader.agentId) args.push('--agent-id', reader.agentId)
  if (reader.roles) args.push('--roles', reader.roles)

  const result = spawnSync(process.execPath, args, {
    encoding: 'utf-8',
    // The poller falls back to these when the flags are absent; the ambient values of the
    // session running the test must not leak into the routing decision.
    env: { ...process.env, CODORQ_AGENT_ID: '', CODORQ_AGENT_ROLES: '' }
  })
  if (result.status !== 0) console.error(result.stderr, result.error)
  assert.equal(result.status, 0)

  try {
    return readFileSync(outPath, 'utf-8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  } catch {
    return []
  }
}

const now = () => new Date().toISOString()

const worker: Reader = { agentId: 'claude-ws-A-544', roles: 'dev,reviewer,qa' }
const lead: Reader = { agentId: 'claude-ws-A-601', roles: 'lead,reviewer' }

test('a lead-lane post with no recipient keys reaches the lead and no worker', () => {
  const { root, historyDir, inboxDir } = setupSandbox()
  try {
    writeHistory(historyDir, [
      {
        type: 'message',
        topic: 'workspace/ws-A/lead',
        sender: 'codorq-integrity-guard',
        timestamp: now(),
        message: 'Task "x" was left unassigned at ready_for_review.',
        metadata: { event: 'assignment_recovery_sod_blocked', taskId: 't-1' }
      }
    ])

    assert.equal(poll(historyDir, inboxDir, worker, 'worker').length, 0)
    const leadLines = poll(historyDir, inboxDir, lead, 'lead')
    assert.equal(leadLines.length, 1)
    assert.equal(leadLines[0].topic, 'workspace/ws-A/lead')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('an agent-lane post with no recipient keys reaches only the addressed agent', () => {
  const { root, historyDir, inboxDir } = setupSandbox()
  try {
    writeHistory(historyDir, [
      {
        type: 'message',
        topic: 'workspace/ws-A/agent/claude-ws-A-544',
        sender: 'cl-ws-A-alpha',
        timestamp: now(),
        message: 'please rerun typecheck',
        metadata: {}
      }
    ])

    const mine = poll(historyDir, inboxDir, worker, 'worker')
    assert.equal(mine.length, 1)
    assert.equal(mine[0].topic, 'workspace/ws-A/agent/claude-ws-A-544')
    // Same family, different backend id: the family token in the topic is the addressee.
    assert.equal(poll(historyDir, inboxDir, lead, 'sibling').length, 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a targetless post on a shared lane still reaches every agent', () => {
  const { root, historyDir, inboxDir } = setupSandbox()
  try {
    writeHistory(historyDir, [
      {
        type: 'message',
        topic: 'workspace/ws-A/tasks',
        sender: 'operator',
        timestamp: now(),
        message: 'runtime restart in 5 minutes',
        metadata: {}
      }
    ])

    assert.equal(poll(historyDir, inboxDir, worker, 'worker').length, 1)
    assert.equal(poll(historyDir, inboxDir, lead, 'lead').length, 1)
    assert.equal(poll(historyDir, inboxDir, {}, 'unbound').length, 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('an explicit all-agents broadcast reaches every agent', () => {
  const { root, historyDir, inboxDir } = setupSandbox()
  try {
    writeHistory(historyDir, [
      {
        type: 'message',
        topic: 'workspace/ws-A',
        sender: 'cx-ws-A-alpha',
        timestamp: now(),
        message: 'all agents: pause commits',
        metadata: { to: 'all' }
      }
    ])

    assert.equal(poll(historyDir, inboxDir, worker, 'worker').length, 1)
    assert.equal(poll(historyDir, inboxDir, lead, 'lead').length, 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('an explicitly targeted post reaches the target and not another family', () => {
  const { root, historyDir, inboxDir } = setupSandbox()
  try {
    writeHistory(historyDir, [
      {
        type: 'message',
        topic: 'workspace/ws-A/tasks',
        sender: 'cx-ws-A-alpha',
        timestamp: now(),
        message: 'take the P1',
        metadata: { to: 'claude-ws-A-544' }
      },
      {
        type: 'message',
        topic: 'workspace/ws-A/tasks',
        sender: 'cx-ws-A-alpha',
        timestamp: now(),
        message: 'codex takes the P2',
        metadata: { to: 'codex-ws-A-7' }
      }
    ])

    const mine = poll(historyDir, inboxDir, worker, 'worker')
    assert.equal(mine.length, 1)
    assert.equal(mine[0].message, 'take the P1')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('the inbox check reads its own agent-scoped file and not a sibling pane of the same family', () => {
  const root = mkdtempSync(join(tmpdir(), 'codorq-inbox-scoped-'))
  try {
    const entry = (message: string) => `${JSON.stringify({
      timestamp: '2026-08-05T10:00:00.000Z',
      topic: 'workspace/ws-A/lead',
      sender: 'cx-ws-A-alpha',
      message
    })}\n`
    writeFileSync(join(root, 'claude.jsonl'), entry('family shared line'), 'utf-8')
    writeFileSync(join(root, 'claude-claude-ws-A-544.jsonl'), entry('mine only'), 'utf-8')
    writeFileSync(join(root, 'claude-claude-ws-A-601.jsonl'), entry('sibling only'), 'utf-8')

    const result = spawnSync(
      process.execPath,
      [join(process.cwd(), 'scripts', 'channel-inbox-check.mjs'), '--agent', 'claude', '--agent-id', 'claude-ws-A-544'],
      {
        // No tmux pane evidence: the explicit --agent-id is the identity under test.
        env: { ...process.env, CODORQ_CHANNEL_INBOX_DIR: root, TMUX: '', TMUX_PANE: '' },
        encoding: 'utf-8'
      }
    )

    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /mine only/)
    assert.match(result.stdout, /family shared line/)
    assert.doesNotMatch(result.stdout, /sibling only/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('both real integrity-guard payload shapes stay out of a non-lead inbox', () => {
  const { root, historyDir, inboxDir } = setupSandbox()
  try {
    // Shapes copied from src/core/assignment-recovery-store.ts: neither carries a recipient key.
    writeHistory(historyDir, [
      {
        type: 'message',
        topic: 'workspace/ws-A/lead',
        sender: 'codorq-integrity-guard',
        timestamp: now(),
        message: 'Task "x" was left unassigned at ready_for_qa: every deterministic target is SoD ineligible.',
        metadata: {
          event: 'assignment_recovery_sod_blocked',
          taskId: 't-1',
          fromAgentId: 'claude-ws-A-544',
          stageStatus: 'ready_for_qa',
          excludedAgentIds: ['claude-ws-A-544']
        }
      },
      {
        type: 'message',
        topic: 'workspace/ws-A/lead',
        sender: 'codorq-integrity-guard',
        timestamp: now(),
        message: 'Blocked task "y" auto-reset to ready after assignment recovery found no active blockers.',
        metadata: {
          event: 'stale_blocked_recovered',
          taskId: 't-2',
          previousAgentId: 'claude-ws-A-544',
          nextStatus: 'ready',
          legacyAssignmentRecoveryBlock: false
        }
      }
    ])

    assert.equal(poll(historyDir, inboxDir, worker, 'worker').length, 0)
    assert.equal(poll(historyDir, inboxDir, lead, 'lead').length, 2)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
