import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryService } from '../src/core/service.js'
import { describeSchedulerAssignmentRoleMismatch } from '../src/core/scheduler-assignment.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { createPaneCaptureStub } from './support/pane-capture-stub.js'

const overnight = new Date(Date.now() - 8 * 60 * 60_000).toISOString()

async function fixture(shape = 'verified') {
  const calls: string[][] = []
  const db = await createTestMemoryDb()
  const capture = createPaneCaptureStub()
  const dataDir = mkdtempSync(join(tmpdir(), 'cq388-postpause-test-'))
  let readyForProbe = false
  const service = new MemoryService(db, {
    namespace: 'work', policy: 'default', sensitivity: 'private', redactSensitive: false,
    dataDir,
    semantic: { enabled: false, provider: 'local-hash', model: 'local-hash-v1', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000 },
    schedulerDisabled: true,
    wakeInputRecheckDelayMs: 0,
    processLister: () => [{ pid: process.pid, ppid: 1, command: readyForProbe && shape === 'foreign-cli' ? 'vim' : 'antigravity' }],
    processStartTimeReader: () => '2020-01-01T00:00:00.000Z',
    tmuxRunner: (args) => {
      calls.push([...args])
      if (args[0] === 'list-panes') return { status: 0, stdout: readyForProbe && shape === 'dead-pane' ? '' : `%900088\ttns-postpause\t0\t2\tag-test\t/tmp/postpause\tantigravity\t${process.pid}\t0\n`, stderr: '' }
      if (args[0] === 'display-message') {
        if (readyForProbe && shape === 'rotated' && args.includes('#{pane_current_command}')) db.raw().prepare('UPDATE terminal_bindings SET status = ? WHERE workspace_id = ?').run('replaced', 'ws-postpause-' + shape)
        return { status: 0, stdout: args.includes('#{pane_current_command}') ? (shape === 'foreign-cli' ? 'vim\n' : 'antigravity\n') : '0', stderr: '' }
      }
      return capture(args) ?? { status: 0, stdout: '', stderr: '' }
    }
  })
  const wsId = 'ws-postpause-' + shape
  service.upsertWorkspace({ id: wsId, title: shape, paths: ['/tmp/postpause'] })
  const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'antigravity', roles: ['qa'], sessionId: 'session-' + shape, displayName: 'ag-test' })
  await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: agent.id, sessionId: 'session-' + shape, primaryPaneId: '%900088', tmuxSessionName: 'tns-postpause', pid: process.pid })
  await service.createTerminalBinding({ workspaceId: wsId, agentId: agent.id, sessionId: 'session-' + shape, tmuxPaneId: '%900088', tmuxSessionName: 'tns-postpause', tmuxWindowIndex: 0, tmuxPaneIndex: 2 })
  db.raw().prepare('UPDATE sessions SET updated_at = ?, last_heartbeat_at = ? WHERE id = ?').run(overnight, overnight, 'session-' + shape)
  db.raw().prepare('UPDATE terminal_bindings SET last_heartbeat_at = ?, updated_at = ? WHERE agent_id = ?').run(overnight, overnight, agent.id)
  if (shape === 'unverified') {
    const row = db.raw().prepare('SELECT metadata_json FROM sessions WHERE id = ?').get('session-' + shape) as { metadata_json: string }
    db.raw().prepare('UPDATE sessions SET metadata_json = ? WHERE id = ?').run(JSON.stringify({ ...JSON.parse(row.metadata_json), primaryPaneId: '%different' }), 'session-' + shape)
  }
  if (shape === 'replaced' || shape === 'transport_dead') db.raw().prepare('UPDATE terminal_bindings SET status = ? WHERE agent_id = ?').run(shape, agent.id)
  if (shape === 'dead-process') db.raw().prepare('UPDATE sessions SET pid = ? WHERE id = ?').run(2_147_483_646, 'session-' + shape)
  if (shape === 'missing-pid') db.raw().prepare('UPDATE sessions SET pid = NULL WHERE id = ?').run('session-' + shape)
  if (shape === 'foreign-claim') {
    mkdirSync(join(dataDir, 'channel-state'))
    writeFileSync(join(dataDir, 'channel-state', 'foreign-session.json'), JSON.stringify({ agentId: 'foreign-agent', sessionId: 'foreign-session', tmuxPane: '%900088', watchPid: process.pid }))
  }
  readyForProbe = true
  calls.length = 0
  return { service, db, calls, wsId, agent }
}

test('post-pause idle report uses verified live ownership without rewriting old heartbeat', async () => {
  const { service, db, calls, wsId, agent } = await fixture()
  try {
    const result = await service.getDispatchableAgentsAsync(wsId)
    assert.ok(result.dispatchable.some(a => a.id === agent.id), JSON.stringify(result.diagnostics))
    assert.equal((await service.getAgentInstanceByIdAsync(agent.id))!.lastHeartbeatAt, overnight)
    assert.equal(calls.some(c => ['set-buffer', 'paste-buffer', 'send-keys'].includes(c[0])), false)
  } finally { await db.close() }
})

test('post-pause stale bindings without verified ownership remain refused', async (t) => {
  for (const shape of ['dead-pane', 'dead-process', 'missing-pid', 'foreign-cli', 'foreign-claim', 'unverified', 'replaced', 'transport_dead', 'rotated']) {
    await t.test(shape, async () => {
      const { service, db, wsId, agent } = await fixture(shape)
      try {
        const result = await service.getDispatchableAgentsAsync(wsId)
        assert.equal(result.dispatchable.some(a => a.id === agent.id), false)
      } finally { await db.close() }
    })
  }
})

test('QA-only diagnostic in ready gets actionable assignment refusal, without stage bypass', async () => {
  const { service, db, wsId, agent, calls } = await fixture()
  try {
    const task = service.createTask({ listId: 'work::workspace-' + wsId, title: 'Collect diagnostic evidence', status: 'ready', actorAgent: 'human', metadata: { workspaceId: wsId, requiredRoles: ['qa'], completionPolicy: 'non_git', acceptanceCriteria: ['Record evidence'], testPlan: ['Read receipts'] } })
    assert.match(describeSchedulerAssignmentRoleMismatch(task, agent) || '', /implementation.*ready|ready.*implementation/)
    const assigned = await (service as any).assignTaskForIdleWakeAsync(wsId, task, agent, 'explicit diagnostic assignment')
    assert.equal(assigned, null)
    assert.equal((await service.getTaskByIdAsync(task.id))!.status, 'ready')
    db.raw().prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?').run(JSON.stringify({ ...task.metadata, assignedAgentId: agent.id }), task.id)
    assert.deepEqual(await (service as any).listExecutableWorkerWakeTasksAsync(wsId, agent.id, true), [], 'a direct pin cannot bypass the final queue')
    assert.equal(calls.some(c => ['set-buffer', 'paste-buffer', 'send-keys'].includes(c[0])), false)
  } finally { await db.close() }
})

test('post-pause default full idle tick maintains transport without treating keepalive as wake ACK', async () => {
  const { service, db, calls, wsId, agent } = await fixture()
  try {
    db.raw().prepare('UPDATE workspaces SET status = ? WHERE id = ?').run('paused', wsId)
    assert.equal((await service.getDispatchableAgentsAsync(wsId)).dispatchable.length, 0)
    db.raw().prepare('UPDATE workspaces SET status = ? WHERE id = ?').run('active', wsId)
    ;(service as any).options.schedulerDisabled = false
    await (service as any).runIdleWakeTick()
    assert.equal((service as any).pendingAcks.size, 0)
    assert.equal(calls.some(c => ['set-buffer', 'paste-buffer', 'send-keys'].includes(c[0])), false)
    assert.ok((await service.getDispatchableAgentsAsync(wsId)).dispatchable.some(a => a.id === agent.id))
  } finally { await db.close() }
})

test('QA verification remains executable only in its reviewed candidate stage', async () => {
  const { service, db, calls, wsId, agent } = await fixture()
  try {
    const commit = 'a'.repeat(40)
    const task = service.createTask({ listId: 'work::workspace-' + wsId, title: 'Verify reviewed candidate', status: 'draft', metadata: { workspaceId: wsId, requiredRoles: ['qa'], assignedAgentId: agent.id, completionPolicy: 'git', evidence: { commit, branch: 'fix/reviewed-fixture' }, lastImplementerAgentId: 'independent-dev', lastReviewerAgentId: 'independent-reviewer' } })
    // Seed review-stamped state in this isolated routing fixture. Production callers
    // cannot author reviewedCandidate or skip the real review transition.
    db.raw().prepare('UPDATE tasks SET status = ?, metadata_json = ? WHERE id = ?').run('ready_for_qa', JSON.stringify({ ...task.metadata, reviewedCandidate: { commit, branch: 'fix/reviewed-fixture' } }), task.id)
    const keys = await (service as any).listExecutableWorkerWakeTasksAsync(wsId, agent.id, true)
    assert.deepEqual(keys, [{ id: task.id, status: 'ready_for_qa' }])
    const current = (await service.getTaskByIdAsync(task.id))!
    assert.equal(describeSchedulerAssignmentRoleMismatch(current, agent), null)
    assert.ok(await (service as any).assignTaskForIdleWakeAsync(wsId, current, agent, 'reviewed candidate verification'))
    ;(service as any).options.schedulerDisabled = false
    await (service as any).runIdleWakeTick()
    assert.equal((await service.getTaskByIdAsync(task.id))!.status, 'ready_for_qa', 'a wake never claims or completes QA')
    assert.equal(calls.filter(c => c[0] === 'paste-buffer').length, 1, 'the default full tick submits one wake for the same reviewed QA task')
  } finally { await db.close() }
})
