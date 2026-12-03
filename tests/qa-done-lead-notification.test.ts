process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { taskAttentionTopics } from '../src/mcp/server.js'
import { createTestMemoryDb } from './support/memory-db.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'

// Task 05ac7ef0 (finding e1d75ce5): a QA agent recorded PASS and moved ecf52da7 to done, yet the lead
// topic got no event and the lead got no wake, because done was never routed to the lead and the
// only done wake required an empty executable backlog or a summary workflow. A QA pass must reach
// the lead once, whatever else is still moving, and must not keep re-waking it afterwards. Since task
// f83b1e7b a QA pass on Git-delivered work lands in tested, which is the completion the lead integrates.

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

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms))

test('done and tested are routed to the lead topic, alongside the existing lead-bound stages', () => {
  const metadata = { assignedAgentId: 'qa-1', requiredRoles: ['qa'] }
  assert.ok(taskAttentionTopics('ws', 'done', metadata, 'qa_in_progress').includes('workspace/ws/lead'))
  assert.ok(!taskAttentionTopics('ws', 'done', metadata, 'done').includes('workspace/ws/lead'), 'a write to an already-done task is not a new completion')
  assert.ok(taskAttentionTopics('ws', 'tested', metadata, 'qa_in_progress').includes('workspace/ws/lead'))
  assert.ok(!taskAttentionTopics('ws', 'tested', metadata, 'tested').includes('workspace/ws/lead'), 'a write to an already-tested task is not a new completion')
  for (const status of ['ready_for_review', 'ready_for_qa', 'qa_failed', 'blocked']) {
    assert.ok(taskAttentionTopics('ws', status, metadata).includes('workspace/ws/lead'), status)
  }
  for (const status of ['in_progress', 'review_in_progress', 'qa_in_progress', 'ready']) {
    assert.ok(!taskAttentionTopics('ws', status, metadata).includes('workspace/ws/lead'), status)
  }
})

test('a QA pass wakes the lead once even while other work remains, and unchanged ticks stay quiet', async () => {
  const db = await createTestMemoryDb()
  const provider = providerProcessFixture()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    wakeLeadDebounceMs: 0,
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: (args) => provider.evidence(args) ?? { status: 0, stdout: '', stderr: '' }
  })
  try {
    const wsId = 'ws-qa-done-lead'
    const listId = `work::workspace-${wsId}`
    service.upsertWorkspace({ id: wsId, title: 'QA done lead wake', paths: ['/tmp/ws-qa-done-lead'] })
    const register = async (roles: string[], sessionId: string, pane: number) => {
      const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles, sessionId })
      provider.declare({ id: `%9100${pane}`, session: `tns-qadone-${pane}`, window: 0, index: pane, family: 'claude' })
      await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: agent.id, sessionId, tmuxSessionName: `tns-qadone-${pane}`, primaryWindowIndex: 0, primaryPaneId: `%9100${pane}` })
      await service.createTerminalBinding({ workspaceId: wsId, agentId: agent.id, sessionId, tmuxSessionName: `tns-qadone-${pane}`, tmuxWindowIndex: 0, tmuxPaneIndex: pane })
      return agent
    }
    const lead = await register(['lead'], 'sess-qadone-lead', 1)
    await service.setWorkspaceLeadAsync({ workspaceId: wsId, agentId: lead.id, actorAgentId: lead.id, trigger: 'manual', leadState: 'locked' })
    await service.touchLivenessAsync('sess-qadone-lead', undefined, true)
    const dev = await register(['dev'], 'sess-qadone-dev', 2)
    const reviewer = await register(['reviewer'], 'sess-qadone-reviewer', 3)
    const qa = await register(['qa'], 'sess-qadone-qa', 4)

    const task = service.createTask({
      listId, title: 'Release blocker under QA', status: 'ready', actorAgentId: dev.id,
      metadata: { workspaceId: wsId, assignedAgentId: dev.id, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'], completionPolicy: 'git', evidence: { branch: 'feat/blocker', commit: 'a'.repeat(40) } }
    })
    // Other executable work keeps the empty-backlog wake quiet, which is the live shape of e1d75ce5.
    service.createTask({
      listId, title: 'Unrelated ready work', status: 'ready', actorAgentId: lead.id,
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    service.updateTask({ id: task.id, status: 'ready_for_qa', actorAgentId: reviewer.id })
    service.updateTask({ id: task.id, status: 'qa_in_progress', actorAgentId: qa.id })
    service.addQaResult({ workspaceId: wsId, taskId: task.id, agentId: qa.id, outcome: 'pass', executedChecks: ['regression'], candidateCommit: 'a'.repeat(40) })
    service.updateTask({ id: task.id, status: 'tested', actorAgentId: qa.id })
    await tick(100)

    const completionWakes = () => service.listChannelHistory(`workspace/${wsId}/scheduler`, 100).filter((row) =>
      typeof row.message === 'string' &&
      (row.message.includes('Scheduler wake attention') || row.message.includes('Scheduler wake sent')) &&
      row.message.includes('Release blocker under QA') && row.message.includes('passed QA and is tested')
    )
    assert.equal(completionWakes().length, 1, 'the QA pass reaches the lead exactly once')

    const leadWakes = () => service.listChannelHistory(`workspace/${wsId}/scheduler`, 100).filter((row) =>
      typeof row.message === 'string' &&
      (row.message.includes('Scheduler wake attention') || row.message.includes('Scheduler wake sent')) &&
      row.message.includes(`(${lead.id})`)
    ).length
    const before = leadWakes()
    for (let index = 0; index < 3; index++) {
      await (service as any).flushLeadWakeAsync(wsId, ['periodic lead check-in'])
      await tick()
    }
    assert.equal(completionWakes().length, 1, 'unchanged completion state does not re-wake the lead')
    assert.equal(leadWakes(), before, 'repeated ticks on unchanged state produce no further lead wake of any title')
  } finally {
    await db.close()
  }
})
