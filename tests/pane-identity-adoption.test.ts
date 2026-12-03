import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import type { MemoryDb } from '../src/db/index.js'
import { IDENTITY_PANE_FORMAT } from '../src/terminal/tmux-orchestrator.js'

const PANE = { tmuxSessionName: 'tns-codorq-runtime', tmuxWindowIndex: 0, tmuxPaneIndex: 7 }
const PANE_ID = '%920007'
const PANE_PID = 920010

function fixtureTmuxRunner(args: readonly string[]) {
  if (args[0] === 'list-panes' && args.includes(IDENTITY_PANE_FORMAT)) {
    return { status: 0, stdout: `${PANE_ID}|0|7|${PANE_PID}|0|${PANE.tmuxSessionName}\n`, stderr: '' }
  }
  if (args[0] === 'list-panes') {
    return { status: 0, stdout: `${PANE_ID}\t${PANE.tmuxSessionName}\t0\t7\tpane\t/tmp/ws\tclaude\t${PANE_PID}\t0\n`, stderr: '' }
  }
  if (args[0] === 'display-message' && args.includes('#{pane_pid}')) return { status: 0, stdout: `${PANE_PID}\n`, stderr: '' }
  if (args[0] === 'display-message' && args.includes('#{socket_path}')) return { status: 0, stdout: '/tmp/codorq-adoption-fixture.sock\n', stderr: '' }
  if (args[0] === 'list-sessions') return { status: 0, stdout: `${Math.floor(Date.now() / 1000) - 60}\n`, stderr: '' }
  return { status: 0, stdout: '', stderr: '' }
}

async function createTestService() {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: { enabled: false } as any,
    tmuxRunner: fixtureTmuxRunner,
    processLister: () => [
      { pid: process.pid, ppid: PANE_PID, command: 'claude' },
      { pid: PANE_PID, ppid: 1, command: 'zsh' }
    ],
    processStartTimeReader: () => new Date(1792010000000).toISOString()
  } as any)
  return { db, service }
}

// The pid that owned this identity is gone: its session row stops being touched and holds no
// live pid. Everything else (agent row, terminal binding) is exactly as a restart leaves it.
function simulatePidLoss(db: MemoryDb, sessionId: string, ageMs = 5 * 60 * 1000) {
  db.raw()
    .prepare('UPDATE sessions SET updated_at = ?, pid = NULL WHERE id = ?')
    .run(new Date(Date.now() - ageMs).toISOString(), sessionId)
}

// A pid that has certainly exited: spawnSync waits for the child and reaps it before returning.
function deadPid(): number {
  const pid = spawnSync('/usr/bin/true').pid
  assert.ok(typeof pid === 'number' && pid > 0, 'expected a pid from the reaped helper process')
  return pid as number
}

function countActiveAgents(db: MemoryDb, workspaceId: string): number {
  const row = db.raw()
    .prepare("SELECT COUNT(*) as n FROM agent_instances WHERE workspace_id = ? AND status = 'active'")
    .get(workspaceId) as { n: number }
  return row.n
}

test('same pane adopts the same agentId and roles across a pid change', async () => {
  const { db, service } = await createTestService()
  try {
    const workspaceId = 'ws-pid-change'
    service.upsertWorkspace({ id: workspaceId, title: 'PID change', paths: ['/tmp/ws-pid-change'] })

    const first = await service.registerAgentInstance({
      workspaceId,
      family: 'claude',
      roles: ['dev', 'reviewer'],
      sessionId: 'sess-pid-1',
      ...PANE
    })
    await service.createTerminalBinding({ workspaceId, agentId: first.id, ...PANE })
    simulatePidLoss(db, 'sess-pid-1')

    const second = await service.registerAgentInstance({
      workspaceId,
      family: 'claude',
      roles: ['dev', 'reviewer'],
      sessionId: 'sess-pid-2',
      ...PANE
    })

    assert.strictEqual(second.id, first.id, 'A pid change on the same pane must not mint a new identity')
    assert.deepStrictEqual([...second.roles].sort(), ['dev', 'reviewer'])
    assert.strictEqual(countActiveAgents(db, workspaceId), 1)
  } finally {
    await db.close()
  }
})

test('same pane adopts the same agentId on an immediate restart, while the old heartbeat is still fresh', async () => {
  const { db, service } = await createTestService()
  try {
    const workspaceId = 'ws-immediate-restart'
    service.upsertWorkspace({ id: workspaceId, title: 'Immediate restart', paths: ['/tmp/ws-immediate-restart'] })

    const first = await service.registerAgentInstance({
      workspaceId, family: 'claude', roles: ['dev'], sessionId: 'sess-immediate-1', ...PANE
    })
    await service.createTerminalBinding({ workspaceId, agentId: first.id, ...PANE })

    // A killed process leaves its pid behind a heartbeat that is only seconds old, so the
    // heartbeat window alone would churn for up to IDENTITY_GUARD_LIVE_SESSION_MS.
    db.raw()
      .prepare('UPDATE sessions SET updated_at = ?, pid = ? WHERE id = ?')
      .run(new Date().toISOString(), deadPid(), 'sess-immediate-1')

    const second = await service.registerAgentInstance({
      workspaceId, family: 'claude', roles: ['dev'], sessionId: 'sess-immediate-2', ...PANE
    })

    assert.strictEqual(second.id, first.id, 'An immediate restart must not wait out the heartbeat window')
    assert.strictEqual(countActiveAgents(db, workspaceId), 1)
  } finally {
    await db.close()
  }
})

test('same pane does not adopt an identity whose process is still running', async () => {
  const { db, service } = await createTestService()
  try {
    const workspaceId = 'ws-live-process'
    service.upsertWorkspace({ id: workspaceId, title: 'Live process', paths: ['/tmp/ws-live-process'] })

    const first = await service.registerAgentInstance({
      workspaceId, family: 'claude', roles: ['dev'], sessionId: 'sess-live-proc-1', ...PANE
    })
    await service.startRuntimeSessionAsync({ workspaceId, agentId: first.id, sessionId: 'sess-live-proc-1', pid: process.pid, primaryPaneId: PANE_ID })
    await service.createTerminalBinding({ workspaceId, agentId: first.id, ...PANE })

    // Own pid, and a heartbeat old enough that only the process can vouch for it.
    db.raw()
      .prepare('UPDATE sessions SET updated_at = ?, pid = ? WHERE id = ?')
      .run(new Date(Date.now() - 5 * 60 * 1000).toISOString(), process.pid, 'sess-live-proc-1')


    await assert.rejects(service.registerAgentInstance({
      workspaceId, family: 'claude', roles: ['dev'], sessionId: 'sess-live-proc-2', ...PANE
    }), /already bound/)
    assert.equal((await service.getAgentInstanceByIdAsync(first.id))?.status, 'active')
  } finally {
    await db.close()
  }
})

test('a stale duplicate binding is not adopted while another identity is live on the same pane', async () => {
  const { db, service } = await createTestService()
  try {
    const workspaceId = 'ws-duplicate-binding'
    service.upsertWorkspace({ id: workspaceId, title: 'Duplicate binding', paths: ['/tmp/ws-duplicate-binding'] })

    const stale = await service.registerAgentInstance({
      workspaceId, family: 'claude', roles: ['dev'], sessionId: 'sess-dup-stale', ...PANE
    })
    await service.createTerminalBinding({ workspaceId, agentId: stale.id, ...PANE })

    // A second identity of the same family ends up bound to the same pane and is genuinely alive:
    // own pid, fresh heartbeat. The stale row above must not become a way around it.
    const live = await service.registerAgentInstance({
      workspaceId, family: 'claude', roles: ['dev'], sessionId: 'sess-dup-live'
    })
    await service.createTerminalBinding({ workspaceId, agentId: live.id, ...PANE })
    assert.notStrictEqual(live.id, stale.id, 'setup: the live occupant must be a distinct identity')
    simulatePidLoss(db, 'sess-dup-stale')
    db.raw()
      .prepare('UPDATE sessions SET updated_at = ?, pid = ? WHERE id = ?')
      .run(new Date().toISOString(), process.pid, 'sess-dup-live')

    // Two 'live' bindings on one pane is the premise of this case: binding creation supersedes the
    // sibling, so the duplicate only exists after a race. Restore it directly, and make it the most
    // recently touched one so candidate ordering offers the stale identity first — ordering must
    // not decide this, the live occupant has to refuse the whole pane.
    db.raw()
      .prepare("UPDATE terminal_bindings SET status = 'live', updated_at = ? WHERE agent_id = ?")
      .run(new Date(Date.now() + 1000).toISOString(), stale.id)

    await assert.rejects(service.registerAgentInstance({
      workspaceId, family: 'claude', roles: ['dev'], sessionId: 'sess-dup-new', ...PANE
    }), /competing pane bindings|already bound/)
  } finally {
    await db.close()
  }
})

test('repeated refreshes from one pane do not grow the live-agent count', async () => {
  const { db, service } = await createTestService()
  try {
    const workspaceId = 'ws-refresh'
    service.upsertWorkspace({ id: workspaceId, title: 'Refresh', paths: ['/tmp/ws-refresh'] })

    const first = await service.registerAgentInstance({
      workspaceId, family: 'claude', roles: ['dev'], sessionId: 'sess-refresh-0', ...PANE
    })
    await service.createTerminalBinding({ workspaceId, agentId: first.id, ...PANE })

    for (let i = 1; i <= 3; i += 1) {
      simulatePidLoss(db, `sess-refresh-${i - 1}`)
      const next = await service.registerAgentInstance({
        workspaceId, family: 'claude', roles: ['dev'], sessionId: `sess-refresh-${i}`, ...PANE
      })
      assert.strictEqual(next.id, first.id, `refresh ${i} must stay on the pane identity`)
    }

    assert.strictEqual(countActiveAgents(db, workspaceId), 1, 'Repeated refreshes must not accumulate live instances')
  } finally {
    await db.close()
  }
})

test('a tombstoned identity is not resurrected through warmStartFrom or a stale pane binding', async () => {
  const { db, service } = await createTestService()
  try {
    const workspaceId = 'ws-tombstone'
    service.upsertWorkspace({ id: workspaceId, title: 'Tombstone', paths: ['/tmp/ws-tombstone'] })

    const ghost = await service.registerAgentInstance({
      workspaceId, family: 'claude', roles: ['dev'], sessionId: 'sess-ghost', ...PANE
    })
    await service.createTerminalBinding({ workspaceId, agentId: ghost.id, ...PANE })

    // Exactly what the presence hook does when a successor takes over the pane (02952260).
    await service.unregisterAgentInstanceAsync(ghost.id, 'pane-rotation')
    simulatePidLoss(db, 'sess-ghost')

    const revived = await service.registerAgentInstance({
      workspaceId,
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess-after-ghost',
      metadata: { warmStartFrom: ghost.id },
      ...PANE
    })

    assert.notStrictEqual(revived.id, ghost.id, 'A pane-rotation tombstone must not be reclaimable')
    const ghostRow = await service.getAgentInstanceByIdAsync(ghost.id)
    assert.notStrictEqual(ghostRow?.status, 'active', 'The tombstoned row must stay retired')
  } finally {
    await db.close()
  }
})

test('lead pointer and task assignment follow the adopted pane identity across a pid change', async () => {
  const { db, service } = await createTestService()
  try {
    const workspaceId = 'ws-lead-continuity'
    service.upsertWorkspace({ id: workspaceId, title: 'Lead continuity', paths: ['/tmp/ws-lead-continuity'] })

    const lead = await service.registerAgentInstance({
      workspaceId, family: 'claude', roles: ['lead', 'dev'], sessionId: 'sess-lead-1', ...PANE
    })
    await service.createTerminalBinding({ workspaceId, agentId: lead.id, ...PANE })
    await service.setWorkspaceLeadAsync({ workspaceId, agentId: lead.id, actorAgentId: lead.id })

    const task = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'Lead owned task',
      status: 'ready',
      metadata: {
        workspaceId,
        assignedAgentId: lead.id,
        requiredRoles: ['lead'],
        acceptanceCriteria: ['done'],
        testPlan: ['verify']
      }
    })

    simulatePidLoss(db, 'sess-lead-1')

    const resumed = await service.registerAgentInstance({
      workspaceId, family: 'claude', roles: ['lead', 'dev'], sessionId: 'sess-lead-2', ...PANE
    })

    assert.strictEqual(resumed.id, lead.id, 'The lead pane must keep its identity across a pid change')
    const workspace = await service.getWorkspaceByIdAsync(workspaceId)
    assert.strictEqual(workspace?.leadAgentId, lead.id, 'The lead pointer must not slide onto a churn identity')
    const reloaded = await service.getTaskByIdAsync(task.id)
    assert.strictEqual(reloaded?.metadata?.assignedAgentId, lead.id)
  } finally {
    await db.close()
  }
})

test('phantom instances without a live session are pruned instead of counting as live', async () => {
  const { db, service } = await createTestService()
  try {
    const workspaceId = 'ws-phantom'
    service.upsertWorkspace({ id: workspaceId, title: 'Phantom', paths: ['/tmp/ws-phantom'] })

    const phantom = await service.registerAgentInstance({
      workspaceId, family: 'claude', roles: ['dev'], sessionId: 'sess-phantom'
    })
    const liveAgent = await service.registerAgentInstance({
      workspaceId, family: 'codex', roles: ['dev'], sessionId: 'sess-live'
    })

    simulatePidLoss(db, 'sess-phantom', 35 * 60 * 1000)
    await service.expireStaleAgents(workspaceId)

    assert.notStrictEqual((await service.getAgentInstanceByIdAsync(phantom.id))?.status, 'active')
    assert.strictEqual((await service.getAgentInstanceByIdAsync(liveAgent.id))?.status, 'active')
    assert.strictEqual(countActiveAgents(db, workspaceId), 1)
  } finally {
    await db.close()
  }
})
