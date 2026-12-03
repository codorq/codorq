import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { createPaneCaptureStub } from './support/pane-capture-stub.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'

process.env.NODE_ENV = 'test'

const semanticDisabled: SemanticRuntimeConfig = {
  enabled: false,
  provider: 'local-hash',
  model: 'local-hash-v1',
  dims: 384,
  minScore: 0.22,
  maxCandidates: 400,
  scoreWeight: 2,
  commandTimeoutMs: 8000
}

test('unroutable stage work creates durable lead attention and retries after a task-local human wait', async () => {
  const calls: string[][] = []
  const capturePane = createPaneCaptureStub({ claudeTargets: true }) // every agent in this suite runs Claude Code
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    wakeLeadDebounceMs: 0,
    wakeLeadCooldownMs: 0,
    tmuxDeliverySleeper: () => {},
    tmuxRunner: (args) => {
      calls.push([...args])
      if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) {
        return { status: 0, stdout: 'claude\n', stderr: '' }
      }
      if (args[0] === 'list-panes') {
        return {
          status: 0,
          stdout: '%990001\ttns-escalation\t0\t1\tlead pane\t/tmp/ws-escalation\tclaude\n%990002\ttns-escalation\t0\t2\tdev pane\t/tmp/ws-escalation\tclaude\n%990003\ttns-escalation\t0\t3\tqa pane\t/tmp/ws-escalation\tclaude\n',
          stderr: ''
        }
      }
      return capturePane(args) ?? { status: 0, stdout: '', stderr: '' }
    }
  })

  try {
    const workspaceId = 'ws-dispatch-lead-escalation'
    const listId = `work::workspace-${workspaceId}`
    service.upsertWorkspace({ id: workspaceId, title: 'Dispatch lead escalation', paths: ['/tmp/ws-dispatch-lead-escalation'] })

    const lead = await service.registerAgentInstance({
      workspaceId,
      family: 'claude',
      roles: ['lead', 'reviewer'],
      sessionId: 'sess-escalation-lead'
    })
    await service.startRuntimeSessionAsync({ workspaceId, agentId: lead.id, sessionId: 'sess-escalation-lead' })
    await service.setWorkspaceLeadAsync({ workspaceId, agentId: lead.id, actorAgentId: lead.id, trigger: 'manual', leadState: 'locked' })
    await service.createTerminalBinding({ workspaceId, agentId: lead.id, sessionId: 'sess-escalation-lead', tmuxSessionName: 'tns-escalation', tmuxWindowIndex: 0, tmuxPaneIndex: 1 })
    await service.updateAgentInstance({ agentId: lead.id, metadata: { activityState: 'waiting_for_human', waitingForHumanReason: 'Approval for another task' } })
    const quiet = new Date(Date.now() - 180_000).toISOString()
    for (const table of ['terminal_bindings', 'sessions']) {
      db.raw().prepare(`UPDATE ${table} SET last_heartbeat_at = ?, updated_at = ? WHERE agent_id = ?`).run(quiet, quiet, lead.id)
    }
    db.raw().prepare("UPDATE terminal_bindings SET status = 'live' WHERE agent_id = ?").run(lead.id)

    const workers = new Map<string, string>()
    for (const [role, sessionId, paneIndex] of [
      ['dev', 'sess-escalation-dev', 2],
      ['qa', 'sess-escalation-qa', 3]
    ] as const) {
      const worker = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: [role], sessionId })
      workers.set(role, worker.id)
      await service.startRuntimeSessionAsync({ workspaceId, agentId: worker.id, sessionId })
      await service.createTerminalBinding({ workspaceId, agentId: worker.id, sessionId, tmuxSessionName: 'tns-escalation', tmuxWindowIndex: 0, tmuxPaneIndex: paneIndex })
    }

    const task = service.createTask({
      listId,
      title: 'Review the access boundary change',
      status: 'ready',
      priority: 0,
      actorAgent: 'human',
      metadata: {
        workspaceId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['The change is reviewed independently'],
        testPlan: ['Check the exact candidate']
      }
    })
    await service.updateTaskAsync({ id: task.id, status: 'in_progress', actorAgentId: workers.get('dev')! })
    await service.updateTaskAsync({ id: task.id, status: 'ready_for_review', actorAgentId: workers.get('dev')! })

    await (service as any).runIdleWakeTick()
    await new Promise((resolve) => setTimeout(resolve, 10))

    const stillUnassigned = await service.getTaskByIdAsync(task.id)
    assert.equal(stillUnassigned?.metadata?.assignedAgentId, undefined, 'the lead is never auto-claimed as reviewer')
    const decision = stillUnassigned?.metadata?.dispatchDecision as Record<string, unknown> | undefined
    assert.equal(decision?.outcome, 'no_eligible_agent')
    assert.equal(decision?.taskStatus, 'ready_for_review')
    assert.deepEqual(decision?.requiredRoles, ['reviewer'])
    assert.match(String(decision?.reasonCode), /no_agents_in_scan|lead_pane_excluded|role_mismatch/)
    assert.match(String(decision?.nextAction), /Route to an available agent/)

    const leadTopic = `workspace/${workspaceId}/lead`
    const notices = service.listChannelHistory(leadTopic, 20).filter((row) =>
      (row.metadata as Record<string, unknown> | undefined)?.kind === 'dispatch_no_eligible_agent' &&
      (row.metadata as Record<string, unknown> | undefined)?.taskId === task.id
    )
    assert.equal(notices.length, 1, 'one durable, task-specific lead notice is written')
    assert.match(notices[0].message, /Review the access boundary change/)
    assert.match(notices[0].message, /ready_for_review/)
    assert.match(notices[0].message, /Required role\(s\): reviewer/)
    assert.equal(calls.some((call) => call[0] === 'send-keys'), false, 'waiting_for_human prevents terminal submission')

    await service.updateAgentInstance({ agentId: lead.id, metadata: { activityState: 'active' } })
    const quietAgain = new Date(Date.now() - 180_000).toISOString()
    for (const table of ['terminal_bindings', 'sessions']) {
      db.raw().prepare(`UPDATE ${table} SET last_heartbeat_at = ?, updated_at = ? WHERE agent_id = ?`).run(quietAgain, quietAgain, lead.id)
    }
    calls.length = 0
    await (service as any).runIdleWakeTick()
    await new Promise((resolve) => setTimeout(resolve, 50))
    for (let retry = 0; retry < 3; retry++) {
      await (service as any).runIdleWakeTick()
      await new Promise((resolve) => setTimeout(resolve, 100))
    }

    assert.equal(
      calls.some((call) => call[0] === 'send-keys' && call.includes('C-m') && call.includes('tns-escalation:0.1')),
      true,
      'a later automatic scheduler tick safely delivers the unchanged refusal after the human wait clears'
    )
    const afterRetry = service.listChannelHistory(leadTopic, 20).filter((row) =>
      (row.metadata as Record<string, unknown> | undefined)?.kind === 'dispatch_no_eligible_agent' &&
      (row.metadata as Record<string, unknown> | undefined)?.taskId === task.id
    )
    assert.equal(afterRetry.length, 1, 'retrying the wake does not duplicate the durable notice')

    await service.updateTaskAsync({ id: task.id, status: 'cancelled', actorAgentId: lead.id })
    await (service as any).runIdleWakeTick()
    const resolved = await service.getTaskByIdAsync(task.id)
    const resolvedDecision = resolved?.metadata?.dispatchDecision as Record<string, unknown> | undefined
    assert.equal(resolvedDecision?.outcome, 'resolved', 'task resolution closes the old refusal')
    assert.equal(resolvedDecision?.resolution, 'task_terminal')
  } finally {
    await db.close()
  }
})

test('release-held task resolves a previously recorded dispatch refusal', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    schedulerDisabled: true
  })

  try {
    const workspaceId = 'ws-dispatch-release-held-resolution'
    service.upsertWorkspace({ id: workspaceId, title: 'Release held refusal resolution', paths: ['/tmp/ws-dispatch-release-held-resolution'] })
    const task = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'Route the held task',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['The task can be routed'],
        testPlan: ['Check routing']
      }
    })
    await (service as any).recordDispatchRefusalAsync(workspaceId, task, 'no_agents_in_scan', 'No dev agent is available.')
    const refused = await service.getTaskByIdAsync(task.id)
    assert.equal((refused?.metadata?.dispatchDecision as Record<string, unknown> | undefined)?.outcome, 'no_eligible_agent')

    await service.updateTaskAsync({ id: task.id, releaseExecution: 'hold' })
    const held = await service.getTaskByIdAsync(task.id)
    await (service as any).recordDispatchRefusalAsync(workspaceId, held, 'release_task_held', 'The task is held by release policy.')

    const resolved = await service.getTaskByIdAsync(task.id)
    const decision = resolved?.metadata?.dispatchDecision as Record<string, unknown> | undefined
    assert.equal(decision?.outcome, 'resolved')
    assert.equal(decision?.resolution, 'delivery_held')

    const resolvedNotices = service.listChannelHistory(`workspace/${workspaceId}/lead`, 20).filter((row) =>
      (row.metadata as Record<string, unknown> | undefined)?.kind === 'dispatch_no_eligible_agent_resolved' &&
      (row.metadata as Record<string, unknown> | undefined)?.taskId === task.id
    )
    assert.equal(resolvedNotices.length, 1, 'the obsolete lead notice is durably resolved when release hold blocks dispatch')
  } finally {
    await db.close()
  }
})
