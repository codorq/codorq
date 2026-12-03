import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MemoryDb } from '../src/db/index.js'
import { MemoryService, type ApprovalRequestRecord } from '../src/core/service.js'
import { partialServiceOptions } from './support/service-options.js'
import { partialMemoryConfig } from './support/memory-db.js'
import { mapApprovalRow } from '../src/core/approvals.js'

function operatorNotification(approval: ApprovalRequestRecord): Record<string, unknown> {
  const value = approval.metadata?.operatorNotification
  assert.ok(value && typeof value === 'object' && !Array.isArray(value))
  return value as Record<string, unknown>
}

async function setup() {
  const db = new MemoryDb(partialMemoryConfig({ engine: 'sqlite', dataDir: ':memory:' }))
  await db.init()
  const service = new MemoryService(db, partialServiceOptions({ namespace: 'work' }))
  return { db, service }
}

test('approval history is namespace-scoped, filtered, searchable, newest-first and bounded', async () => {
  const { service, db } = await setup()
  await service.upsertWorkspaceAsync({ id: 'history-ws-a', title: 'Alpha workspace', paths: ['/alpha'] })
  await service.upsertWorkspaceAsync({ id: 'history-ws-b', title: 'Beta workspace', paths: ['/beta'] })
  await service.upsertWorkspaceAsync({ id: 'history-ws-other', title: 'Other namespace', paths: ['/other'], namespace: 'other' })
  const otherService = new MemoryService(db, partialServiceOptions({ namespace: 'other' }))
  const alpha = await service.registerAgentInstance({ workspaceId: 'history-ws-a', family: 'codex', roles: ['dev'], sessionId: 'history-alpha', metadata: { displayName: 'Alpha requester' } })
  const beta = await service.registerAgentInstance({ workspaceId: 'history-ws-b', family: 'claude', roles: ['dev'], sessionId: 'history-beta', metadata: { displayName: 'Beta requester' } })
  const foreign = await otherService.registerAgentInstance({ workspaceId: 'history-ws-other', family: 'codex', roles: ['dev'], sessionId: 'history-other', metadata: { displayName: 'Foreign requester' } })
  const add = (workspaceId: string, agentId: string, sessionId: string, description: string) => service.createApprovalRequestAsync({
    workspaceId, agentId, sessionId, requestType: 'e2e_pipeline', description,
    metadata: { scope: 'branch fix/sample-navigation', note: 'Run the approved pipelines only' }
  })
  const recent = await add('history-ws-a', alpha.id, 'history-alpha', 'Push fix and run E2E pipelines')
  const denied = await add('history-ws-a', alpha.id, 'history-alpha', 'Deny production credential rotation')
  const old = await add('history-ws-a', alpha.id, 'history-alpha', 'Old migration approval')
  const otherWorkspace = await add('history-ws-b', beta.id, 'history-beta', 'Beta workspace decision')
  const foreignNamespace = await otherService.createApprovalRequestAsync({
    workspaceId: 'history-ws-other', agentId: foreign.id, sessionId: 'history-other', requestType: 'e2e_pipeline', description: 'Foreign namespace decision'
  })
  for (const [approval, status, decidedBy] of [
    [recent, 'approved', 'operator-ui'],
    [denied, 'denied', 'operator-ui'],
    [old, 'approved', 'operator-ui'],
    [otherWorkspace, 'approved', 'operator-ui'],
    [foreignNamespace, 'approved', 'operator-ui']
  ] as const) {
    const owner = approval.id === foreignNamespace.id ? otherService : service
    await owner.resolveApprovalRequestAsync({ id: approval.id, status, decidedBy }, { route: 'operator_ui' })
  }
  const sqlite = db.getAdapter().requireSqlite()
  sqlite.prepare('UPDATE approvals SET decided_at = ? WHERE id = ?').run('2026-10-08T12:00:00.000Z', recent.id)
  sqlite.prepare('UPDATE approvals SET decided_at = ? WHERE id = ?').run('2026-10-07T12:00:00.000Z', denied.id)
  sqlite.prepare('UPDATE approvals SET decided_at = ? WHERE id = ?').run('2024-01-04T12:00:00.000Z', old.id)
  sqlite.prepare('UPDATE approvals SET decided_at = ? WHERE id = ?').run('2026-10-06T12:00:00.000Z', otherWorkspace.id)

  const recentPage = await service.listApprovalHistoryAsync({
    workspaceId: 'history-ws-a', statuses: ['approved', 'denied'], from: '2026-10-01', to: '2026-10-09', limit: 1
  })
  assert.equal(recentPage.total, 2)
  assert.equal(recentPage.items.length, 1)
  assert.equal(recentPage.items[0].id, recent.id)
  assert.equal(recentPage.items[0].agentDisplayName, 'Alpha requester')
  assert.equal(recentPage.items[0].workspaceTitle, 'Alpha workspace')
  assert.equal(recentPage.items[0].decidedBy, 'operator-ui')
  assert.equal(recentPage.hasMore, true)

  const secondPage = await service.listApprovalHistoryAsync({
    workspaceId: 'history-ws-a', statuses: ['approved', 'denied'], from: '2026-10-01', to: '2026-10-09', limit: 1, offset: 1
  })
  assert.equal(secondPage.items[0].id, denied.id)
  assert.equal(secondPage.hasMore, false)

  const archiveSearch = await service.listApprovalHistoryAsync({
    workspaceId: 'history-ws-other', query: 'Foreign requester', statuses: ['approved'], limit: 10
  })
  assert.equal(archiveSearch.total, 0, 'the service pins history to its own namespace')
  const oldPage = await service.listApprovalHistoryAsync({ workspaceId: 'history-ws-a', from: '2024-01-01', to: '2024-01-31' })
  assert.equal(oldPage.total, 1)
  assert.equal(oldPage.items[0].id, old.id)
  const betaPage = await service.listApprovalHistoryAsync({ workspaceId: 'history-ws-b' })
  assert.deepEqual(betaPage.items.map((item) => item.id), [otherWorkspace.id])

  await db.close()
})

test('approval request lifecycle', async (t) => {
  const { service, db } = await setup()

  const wsId = 'ws1'
  await service.upsertWorkspaceAsync({ id: wsId, title: 'WS1', paths: ['/'] })

  const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })
  const sessionId = 'session-123'
  await service.startRuntimeSessionAsync({ agentId: agent.id, workspaceId: wsId, sessionId })

  await t.test('create approval request persists and updates agent state', async () => {
    const approval = await service.createApprovalRequestAsync({
      workspaceId: wsId,
      sessionId,
      agentId: agent.id,
      requestType: 'write_file',
      description: 'Requesting permission to overwrite src/index.ts'
    })

    assert.equal(approval.status, 'pending')
    assert.equal(approval.requestType, 'write_file')
    const notification = operatorNotification(approval)
    assert.equal(notification.status, 'pending')
    assert.equal(notification.channel, 'ui')
    assert.equal(notification.delayMs, 60_000)
    assert.match(notification.pushAfter as string, /^\d{4}-\d{2}-\d{2}T/)

    const updatedAgent = await service.getAgentInstanceByIdAsync(agent.id)
    assert.equal(updatedAgent?.metadata?.activityState, 'waiting_for_human')
    assert.match(updatedAgent?.metadata?.waitingForHumanReason as string, /Pending approval/)
    assert.equal(typeof updatedAgent?.metadata?.waitingForHumanApprovalId, 'string')

    const pending = await service.listPendingApprovalsAsync(wsId)
    assert.equal(pending.length, 1)
    assert.equal(pending[0].id, approval.id)
    assert.equal(pending[0].metadata?.operatorNotification && typeof pending[0].metadata.operatorNotification, 'object')
  })

  await t.test('pending approvals are exposed as operator actions', async () => {
    const approval = await service.createApprovalRequestAsync({
      workspaceId: wsId,
      sessionId,
      agentId: agent.id,
      requestType: 'lead_handoff_request',
      description: 'Need operator to confirm lead handoff',
      metadata: {
        taskId: 'task-operator-1',
        taskTitle: 'Operator handoff task',
        notificationDelayMs: 0
      }
    })

    const actions = await service.listPendingOperatorActionsAsync(wsId)
    const action = actions.find((item) => item.approvalId === approval.id)
    assert.ok(action)
    assert.equal(action.kind, 'lead_handoff_request')
    assert.equal(action.workspaceTitle, 'WS1')
    assert.equal(action.agentDisplayName, agent.displayName)
    assert.equal(action.taskTitle, 'Operator handoff task')
    assert.deepEqual(action.safeActions, ['approve', 'deny', 'open_codorq'])

    // The Agents tab renders action.notification.status and action.notification.channel
    // unconditionally (web/src/AgentsTab.tsx) and keys rows on action.id, so a record missing
    // any of these throws "Cannot read properties of undefined" and the whole view fails to
    // render (0dc3ed4c) — this pins the boundary that must keep producing them.
    assert.equal(action.id, approval.id)
    assert.equal(typeof action.ageMs, 'number')
    assert.ok(action.ageMs >= 0)
    assert.ok(action.notification && typeof action.notification === 'object')
    assert.equal(action.notification.status, 'pending')
    assert.equal(action.notification.channel, 'ui')
  })

  await t.test('operator notification processor sends once and respects cooldown', async () => {
    const approval = await service.createApprovalRequestAsync({
      workspaceId: wsId,
      sessionId,
      agentId: agent.id,
      requestType: 'permission_prompt',
      description: 'Run command with token=abc123',
      metadata: { notificationDelayMs: 0 }
    })
    const sent: string[] = []
    const first = await service.processPendingOperatorNotificationsAsync({
      enabled: true,
      delayMs: 0,
      cooldownMs: 60_000,
      now: new Date('2030-01-01T00:00:00.000Z'),
      send: async (action) => {
        sent.push(action.approvalId)
        return { ok: true }
      }
    })
    assert.ok(first.sent >= 1)
    assert.ok(sent.includes(approval.id))

    const second = await service.processPendingOperatorNotificationsAsync({
      enabled: true,
      delayMs: 0,
      cooldownMs: 60_000,
      now: new Date('2030-01-01T00:00:30.000Z'),
      send: async (action) => {
        sent.push(action.approvalId)
        return { ok: true }
      }
    })
    assert.equal(second.sent, 0)

    const updated = await service.getApprovalRequestByIdAsync(approval.id)
    const notification = updated?.metadata?.operatorNotification as Record<string, unknown>
    assert.equal(notification.status, 'sent')
    assert.equal(notification.channel, 'slack')
  })

  await t.test('resolve approval request updates state and agent', async () => {
    for (const stale of await service.listPendingApprovalsAsync(wsId)) {
      await service.resolveApprovalRequestAsync({
        id: stale.id,
        status: 'denied',
        decidedBy: 'test-cleanup'
      })
    }
    const approval = await service.createApprovalRequestAsync({
      workspaceId: wsId,
      sessionId,
      agentId: agent.id,
      requestType: 'write_file',
      description: 'Requesting permission to overwrite src/index.ts'
    })

    const resolved = await service.resolveApprovalRequestAsync({
      id: approval.id,
      status: 'approved',
      decidedBy: 'human-operator'
    })

    assert.equal(resolved.status, 'approved')
    assert.equal(resolved.decidedBy, 'human-operator')
    assert.ok(resolved.decidedAt)
    const notification = operatorNotification(resolved)
    assert.equal(notification.status, 'suppressed')
    assert.equal(notification.resolvedStatus, 'approved')
    assert.equal(notification.resolvedAt, resolved.decidedAt)

    const updatedAgent = await service.getAgentInstanceByIdAsync(agent.id)
    // Should revert to 'active' since no more pending approvals
    assert.equal(updatedAgent?.metadata?.activityState, 'active')
    assert.ok(!updatedAgent?.metadata?.waitingForHumanReason, 'Reason should be cleared')
    assert.ok(!updatedAgent?.metadata?.waitingForHumanApprovalId, 'Approval id should be cleared')
  })

  await t.test('create approval request honors explicit notification delay metadata', async () => {
    const approval = await service.createApprovalRequestAsync({
      workspaceId: wsId,
      sessionId,
      agentId: agent.id,
      requestType: 'shell',
      description: 'Requesting shell access',
      metadata: { notificationDelayMs: 5 }
    })

    assert.equal(approval.metadata?.notificationDelayMs, 5)
    assert.equal(operatorNotification(approval).delayMs, 5)

    await service.resolveApprovalRequestAsync({ id: approval.id, status: 'denied', decidedBy: 'op' })
  })

  await t.test('cannot overwrite resolved approval', async () => {
    const list = await service.listPendingApprovalsAsync(wsId)
    // We already resolved the one from previous subtest, but let's find it.
    // Actually listPendingApprovalsAsync only returns pending.
    // I'll create a new one, resolve it, then try to resolve again.
    const approval = await service.createApprovalRequestAsync({
      workspaceId: wsId, sessionId, agentId: agent.id, requestType: 'test', description: 'desc'
    })
    await service.resolveApprovalRequestAsync({ id: approval.id, status: 'approved', decidedBy: 'op' })

    await assert.rejects(async () => {
      await service.resolveApprovalRequestAsync({ id: approval.id, status: 'denied', decidedBy: 'op' })
    }, /is already approved/)
  })

  await t.test('expire stale approvals', async () => {
    const past = new Date(Date.now() - 1000).toISOString()
    const approval = await service.createApprovalRequestAsync({
      workspaceId: wsId, sessionId, agentId: agent.id, requestType: 'expire-test',
      description: 'will expire', expiresAt: past
    })

    const agentBefore = await service.getAgentInstanceByIdAsync(agent.id)
    assert.equal(agentBefore?.metadata?.activityState, 'waiting_for_human')

    const expiredCount = await service.expireAllStaleApprovalsAsync()
    assert.equal(expiredCount, 1)

    const updated = await service.getApprovalRequestByIdAsync(approval.id)
    assert.equal(updated?.status, 'expired')

    const agentAfter = await service.getAgentInstanceByIdAsync(agent.id)
    assert.equal(agentAfter?.metadata?.activityState, 'active')
  })

  await db.close()
})

test('mapApprovalRow converts Date timestamps to ISO strings', () => {
  const dateObj = new Date('2026-08-11T12:00:00.000Z')

  const mapped = mapApprovalRow({
    id: 'test-id',
    workspace_id: 'ws-1',
    session_id: 'sess-1',
    agent_id: 'agent-1',
    request_type: 'task_completion',
    description: 'test',
    status: 'pending',
    created_at: dateObj,
    decided_at: dateObj,
    expires_at: dateObj
  })

  assert.equal(mapped.createdAt, '2026-08-11T12:00:00.000Z')
  assert.equal(mapped.decidedAt, '2026-08-11T12:00:00.000Z')
  assert.equal(mapped.expiresAt, '2026-08-11T12:00:00.000Z')
})

test('mapApprovalRow preserves string timestamps and absent optional timestamps', () => {
  const mapped = mapApprovalRow({
    id: 'test-id',
    workspace_id: 'ws-1',
    session_id: 'sess-1',
    agent_id: 'agent-1',
    request_type: 'task_completion',
    description: 'test',
    status: 'pending',
    created_at: '2026-08-11T12:00:00.000Z',
    decided_at: null,
    expires_at: null
  })

  assert.equal(mapped.createdAt, '2026-08-11T12:00:00.000Z')
  assert.equal(mapped.decidedAt, undefined)
  assert.equal(mapped.expiresAt, undefined)
})

test('approval resolution authorization by route', async (t) => {
  const { service, db } = await setup()
  const wsId = 'ws-approvals-authz'
  const otherWsId = 'ws-approvals-other'
  await service.upsertWorkspaceAsync({ id: wsId, title: 'Authz', paths: ['/'] })
  await service.upsertWorkspaceAsync({ id: otherWsId, title: 'Other', paths: ['/'] })
  const requester = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })
  const lead = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['lead'] })
  const outsider = await service.registerAgentInstance({ workspaceId: otherWsId, family: 'claude', roles: ['lead'] })
  const sessionId = 'session-authz'
  await service.startRuntimeSessionAsync({ agentId: requester.id, workspaceId: wsId, sessionId })

  const createPending = () => service.createApprovalRequestAsync({
    workspaceId: wsId,
    sessionId,
    agentId: requester.id,
    requestType: 'shell',
    description: 'rm -rf build',
    metadata: { notificationDelayMs: 0 }
  })

  await t.test('the requesting agent cannot resolve its own request, even claiming to be HUMAN', async () => {
    const approval = await createPending()
    await assert.rejects(
      () => service.resolveApprovalRequestAsync(
        { id: approval.id, status: 'approved', decidedBy: 'HUMAN' },
        { route: 'agent', actorAgentId: requester.id, actorWorkspaceId: wsId }
      ),
      /refused \(self_approval\)/
    )
    assert.equal((await service.getApprovalRequestByIdAsync(approval.id))?.status, 'pending')
  })

  await t.test('an unbound agent session and a mismatched actorAgentId are refused', async () => {
    const approval = await createPending()
    await assert.rejects(
      () => service.resolveApprovalRequestAsync(
        { id: approval.id, status: 'approved', decidedBy: 'lead' },
        { route: 'agent' }
      ),
      /refused \(unbound_agent\)/
    )
    await assert.rejects(
      () => service.resolveApprovalRequestAsync(
        { id: approval.id, status: 'approved', decidedBy: 'lead', actorAgentId: lead.id },
        { route: 'agent', actorAgentId: requester.id, actorWorkspaceId: wsId, claimedActorAgentId: lead.id }
      ),
      /refused \(actor_mismatch\)/
    )
    assert.equal((await service.getApprovalRequestByIdAsync(approval.id))?.status, 'pending')
  })

  await t.test('an agent from another workspace is refused', async () => {
    const approval = await createPending()
    await assert.rejects(
      () => service.resolveApprovalRequestAsync(
        { id: approval.id, status: 'denied', decidedBy: 'outsider' },
        { route: 'agent', actorAgentId: outsider.id, actorWorkspaceId: otherWsId }
      ),
      /refused \(cross_workspace\)/
    )
  })

  await t.test('an agent route refuses a human-claiming decidedBy and otherwise records kind agent', async () => {
    const approval = await createPending()
    for (const claim of ['HUMAN', 'operator', 'operator-ui', 'Operator Feed']) {
      await assert.rejects(
        () => service.resolveApprovalRequestAsync(
          { id: approval.id, status: 'approved', decidedBy: claim },
          { route: 'agent', actorAgentId: lead.id, actorWorkspaceId: wsId }
        ),
        /refused \(human_claim\)/
      )
    }
    const resolved = await service.resolveApprovalRequestAsync(
      { id: approval.id, status: 'approved', decidedBy: 'cx-codorq-lead', actorAgentId: lead.id },
      { route: 'agent', actorAgentId: lead.id, actorWorkspaceId: wsId, claimedActorAgentId: lead.id }
    )
    assert.equal(resolved.status, 'approved')
    assert.equal(resolved.decidedByKind, 'agent')
    assert.equal(resolved.metadata?.decidedByAgentId, lead.id)
    const reread = await service.getApprovalRequestByIdAsync(approval.id)
    assert.equal(reread?.decidedByKind, 'agent')
  })

  await t.test('the web operator route records a human decision as operator_ui and posts the feed row', async () => {
    const approval = await createPending()
    const resolved = await service.resolveApprovalRequestAsync(
      { id: approval.id, status: 'denied', decidedBy: 'operator-ui', metadata: { resolvedFrom: 'operator-ui' } },
      { route: 'operator_ui' }
    )
    assert.equal(resolved.decidedByKind, 'operator_ui')
    assert.equal(resolved.metadata?.decidedByAgentId, undefined)
    const row = service.listChannelHistory(`workspace/${wsId}/instructions`, 50)
      .find((entry) => (entry.metadata as any)?.approval?.id === approval.id)
    assert.ok(row, 'resolution row reaches the operator feed topic')
    assert.equal((row!.metadata as any).kind, 'approval')
    assert.deepEqual((row!.metadata as any).approval, {
      id: approval.id, resolved: true, status: 'denied', decidedBy: 'operator-ui', decidedByKind: 'operator_ui'
    })
    assert.match(row!.message, /decided by operator-ui \(operator_ui\)/)
  })

  await t.test('internal callers without a route are recorded as system', async () => {
    const approval = await createPending()
    const resolved = await service.resolveApprovalRequestAsync({ id: approval.id, status: 'approved', decidedBy: 'expiry-sweep' })
    assert.equal(resolved.decidedByKind, 'system')
  })

  await db.close()
})
