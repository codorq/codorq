import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService, type TaskRecord } from '../src/core/service.js'
import {
  collectStageSodExcludedAgentIds,
  satisfiesSeparationOfDuties
} from '../src/core/dispatcher/dispatch.js'
import { selectRoleReadyWakeCandidate } from '../src/core/scheduler-wake.js'
import { createTestMemoryDb } from './support/memory-db.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'

const workspaceId = 'ws-integration-source-sod'
const listId = `work::workspace-${workspaceId}`
const semantic: SemanticRuntimeConfig = {
  enabled: false,
  provider: 'local-hash',
  model: 'local-hash-v1',
  dims: 384,
  minScore: 0.22,
  maxCandidates: 400,
  scoreWeight: 2,
  commandTimeoutMs: 8000
}

async function fixture() {
  const memoryDb = await createTestMemoryDb()
  const service = new MemoryService(memoryDb, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic
  })
  const db = memoryDb.raw()
  const now = new Date().toISOString()
  db.prepare(`
    INSERT INTO workspaces (id, title, namespace, lead_agent_id, lead_state, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(workspaceId, 'Integration source SoD', 'work', 'lead', 'locked', now, now)
  const register = (id: string, roles: string[]) => db.prepare(`
    INSERT INTO agent_instances (id, workspace_id, family, display_name, role_json, status, registered_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, workspaceId, 'codex', id, JSON.stringify(roles), 'active', now, now)
  register('lead', ['lead'])
  register('source-dev-a', ['dev', 'reviewer', 'qa'])
  register('source-reviewer-a', ['reviewer', 'qa'])
  register('source-dev-b', ['dev', 'reviewer', 'qa'])
  register('source-reviewer-b', ['reviewer', 'qa'])
  register('integrator', ['dev', 'reviewer', 'qa'])
  register('independent', ['reviewer', 'qa'])
  return { memoryDb, service, db }
}

function completeSourceReview(service: MemoryService, id: string, dev: string, reviewer: string): void {
  service.createTask({
    id,
    listId,
    title: `Source ${id}`,
    status: 'ready',
    actorAgentId: dev,
    metadata: {
      workspaceId,
      assignedAgentId: dev,
      requiredRoles: ['dev'],
      evidence: { commit: 'a'.repeat(40), branch: `feat/${id}` },
      acceptanceCriteria: ['AC'],
      testPlan: ['TP']
    }
  })
  service.updateTask({ id, status: 'in_progress', actorAgentId: dev })
  service.updateTask({ id, status: 'ready_for_review', actorAgentId: dev })
  service.updateTask({ id, status: 'review_in_progress', actorAgentId: reviewer })
  service.updateTask({ id, status: 'ready_for_qa', actorAgentId: reviewer })
}

test('integration task derives all source actors and excludes them from review and QA', async () => {
  const { memoryDb, service } = await fixture()
  try {
    completeSourceReview(service, 'source-a', 'source-dev-a', 'source-reviewer-a')
    completeSourceReview(service, 'source-b', 'source-dev-b', 'source-reviewer-b')

    const integration = service.createTask({
      id: 'integration',
      listId,
      title: 'Integrate source tasks',
      status: 'ready',
      actorAgentId: 'integrator',
      metadata: {
        workspaceId,
        assignedAgentId: 'integrator',
        requiredRoles: ['dev'],
        sourceTaskIds: ['source-a', 'source-b'],
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })

    assert.deepEqual(integration.metadata?.sourceTaskIds, ['source-a', 'source-b'])
    assert.deepEqual(integration.metadata?.sourceSodActors, {
      implementers: ['source-dev-a', 'source-dev-b'],
      reviewers: ['source-reviewer-a', 'source-reviewer-b']
    })

    const reviewExcluded = collectStageSodExcludedAgentIds(integration.metadata, 'ready_for_review')
    const qaExcluded = collectStageSodExcludedAgentIds(integration.metadata, 'ready_for_qa')
    for (const id of ['source-dev-a', 'source-reviewer-a', 'source-dev-b', 'source-reviewer-b']) {
      assert.equal(reviewExcluded.has(id), true)
      assert.equal(qaExcluded.has(id), true)
      assert.equal(satisfiesSeparationOfDuties(integration as any, 'codex', 'ready_for_review', [], false, id), false)
      assert.equal(satisfiesSeparationOfDuties(integration as any, 'codex', 'ready_for_qa', [], false, id), false)
    }
    assert.equal(satisfiesSeparationOfDuties(integration as any, 'codex', 'ready_for_review', [], false, 'independent'), true)

    service.updateTask({ id: integration.id, status: 'in_progress', actorAgentId: 'integrator' })
    const handedOff = service.updateTask({
      id: integration.id,
      status: 'ready_for_review',
      actorAgentId: 'integrator',
      metadata: { assignedAgentId: 'source-reviewer-a' }
    })
    assert.equal(handedOff.metadata?.assignedAgentId, undefined, 'a source actor pin must be neutralized into role pull')
    const wakeAgent = (id: string) => ({
      id,
      family: 'codex',
      roles: ['reviewer'],
      status: 'idle',
      displayName: id,
      registeredAt: '2026-09-26T00:00:00.000Z',
      updatedAt: '2026-09-26T00:00:00.000Z',
      metadata: {}
    }) as any
    const wakeBinding = (id: string, pane: number) => ({
      id: `binding-${id}`,
      workspaceId,
      agentId: id,
      sessionId: `session-${id}`,
      status: 'live',
      tmuxSessionName: 'tns-integration-source-sod',
      tmuxWindowIndex: 1,
      tmuxPaneIndex: pane,
      createdAt: '2026-09-26T00:00:00.000Z',
      updatedAt: '2026-09-26T00:00:00.000Z'
    }) as any
    const refusals = new Map<string, string>()
    const sourceOnly = selectRoleReadyWakeCandidate({
      task: handedOff,
      graph: { list: null, tasks: [handedOff], dependencies: [] },
      workspace: null,
      bindings: [wakeBinding('source-reviewer-a', 1)],
      agents: [wakeAgent('source-reviewer-a')],
      agentRoutingScores: new Map([['source-reviewer-a', 3]]),
      occupiedAgentIds: new Set(),
      refusals
    } as any)
    assert.equal(sourceOnly, null)
    assert.equal(refusals.get('source-reviewer-a'), 'separation_of_duties')
    const independentWake = selectRoleReadyWakeCandidate({
      task: handedOff,
      graph: { list: null, tasks: [handedOff], dependencies: [] },
      workspace: null,
      bindings: [wakeBinding('source-reviewer-a', 1), wakeBinding('independent', 2)],
      agents: [wakeAgent('source-reviewer-a'), wakeAgent('independent')],
      agentRoutingScores: new Map([['source-reviewer-a', 3], ['independent', 3]]),
      occupiedAgentIds: new Set()
    } as any)
    assert.equal(independentWake?.agent.id, 'independent')
    assert.throws(
      () => service.updateTask({ id: integration.id, status: 'review_in_progress', actorAgentId: 'source-reviewer-a' }),
      /cannot review integration task.*source task/
    )
    service.updateTask({ id: integration.id, status: 'review_in_progress', actorAgentId: 'independent' })
    service.updateTask({ id: integration.id, status: 'ready_for_qa', actorAgentId: 'independent' })
    assert.throws(
      () => service.updateTask({ id: integration.id, status: 'qa_in_progress', actorAgentId: 'source-dev-b' }),
      /cannot perform QA on integration task.*source task/
    )
  } finally {
    await memoryDb.close()
  }
})

test('late source reviewers refresh integration routing exclusions for review and QA', async () => {
  const { memoryDb, service } = await fixture()
  try {
    service.createTask({
      id: 'late-source',
      listId,
      title: 'Late-reviewed source',
      status: 'ready',
      actorAgentId: 'source-dev-a',
      metadata: {
        workspaceId,
        assignedAgentId: 'source-dev-a',
        requiredRoles: ['dev'],
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })
    service.updateTask({ id: 'late-source', status: 'in_progress', actorAgentId: 'source-dev-a' })
    service.updateTask({ id: 'late-source', status: 'ready_for_review', actorAgentId: 'source-dev-a' })

    const integration = service.createTask({
      id: 'late-integration',
      listId,
      title: 'Integration handed off before source review',
      status: 'ready',
      actorAgentId: 'integrator',
      metadata: {
        workspaceId,
        assignedAgentId: 'integrator',
        requiredRoles: ['dev'],
        sourceTaskIds: ['late-source'],
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })
    service.updateTask({ id: integration.id, status: 'in_progress', actorAgentId: 'integrator' })
    service.updateTask({
      id: integration.id,
      status: 'ready_for_review',
      actorAgentId: 'integrator',
      metadata: {
        assignedAgentId: 'source-reviewer-a',
        reviewAssignedAgentId: 'source-reviewer-a',
        assignedClaim: { agentId: 'source-reviewer-a' },
        wakeSubmission: { agentId: 'source-reviewer-a', state: 'submitted' },
        routing: { reviewAssignedAgentId: 'source-reviewer-a' }
      }
    })

    service.updateTask({ id: 'late-source', status: 'review_in_progress', actorAgentId: 'source-reviewer-a' })
    service.updateTask({ id: 'late-source', status: 'ready_for_qa', actorAgentId: 'source-reviewer-a' })

    const refreshed = service.getTaskDetail(integration.id)
    assert.ok(refreshed)
    assert.deepEqual(refreshed.metadata?.sourceSodActors, {
      implementers: ['source-dev-a'],
      reviewers: ['source-reviewer-a']
    })
    assert.equal(refreshed.metadata?.assignedAgentId, undefined)
    assert.equal(refreshed.metadata?.reviewAssignedAgentId, undefined)
    assert.equal(refreshed.metadata?.assignedClaim, undefined)
    assert.equal(refreshed.metadata?.wakeSubmission, undefined)
    assert.equal(
      (refreshed.metadata?.routing as Record<string, unknown> | undefined)?.reviewAssignedAgentId,
      undefined
    )
    const agent = {
      id: 'source-reviewer-a',
      family: 'codex',
      roles: ['reviewer', 'qa'],
      status: 'idle',
      displayName: 'source-reviewer-a',
      registeredAt: '2026-09-26T00:00:00.000Z',
      updatedAt: '2026-09-26T00:00:00.000Z',
      metadata: {}
    } as any
    const binding = {
      id: 'binding-source-reviewer-a',
      workspaceId,
      agentId: 'source-reviewer-a',
      sessionId: 'session-source-reviewer-a',
      status: 'live',
      tmuxSessionName: 'tns-integration-source-sod',
      tmuxWindowIndex: 1,
      tmuxPaneIndex: 1,
      createdAt: '2026-09-26T00:00:00.000Z',
      updatedAt: '2026-09-26T00:00:00.000Z'
    } as any
    const reviewCandidate = selectRoleReadyWakeCandidate({
      task: refreshed,
      graph: { list: null, tasks: [refreshed], dependencies: [] },
      workspace: null,
      bindings: [binding],
      agents: [agent],
      agentRoutingScores: new Map([['source-reviewer-a', 3]]),
      occupiedAgentIds: new Set()
    } as any)
    assert.equal(reviewCandidate, null, 'automatic review routing excludes a reviewer recorded after integration handoff')
    assert.throws(
      () => service.updateTask({ id: integration.id, status: 'review_in_progress', actorAgentId: 'source-reviewer-a' }),
      /cannot review integration task.*source task/
    )

    service.updateTask({ id: integration.id, status: 'review_in_progress', actorAgentId: 'independent' })
    const readyForQa = service.updateTask({ id: integration.id, status: 'ready_for_qa', actorAgentId: 'independent' })
    const qaCandidate = selectRoleReadyWakeCandidate({
      task: readyForQa,
      graph: { list: null, tasks: [readyForQa], dependencies: [] },
      workspace: null,
      bindings: [binding],
      agents: [agent],
      agentRoutingScores: new Map([['source-reviewer-a', 3]]),
      occupiedAgentIds: new Set()
    } as any)
    assert.equal(qaCandidate, null, 'automatic QA routing keeps the late source reviewer excluded')
  } finally {
    await memoryDb.close()
  }
})

test('late source review-finding authors refresh integration routing exclusions', async () => {
  const { memoryDb, service } = await fixture()
  try {
    service.createTask({
      id: 'finding-source',
      listId,
      title: 'Source reviewed by finding',
      status: 'ready',
      actorAgentId: 'source-dev-a',
      metadata: {
        workspaceId,
        assignedAgentId: 'source-dev-a',
        requiredRoles: ['dev'],
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })
    service.updateTask({ id: 'finding-source', status: 'in_progress', actorAgentId: 'source-dev-a' })
    service.updateTask({ id: 'finding-source', status: 'ready_for_review', actorAgentId: 'source-dev-a' })

    const integration = service.createTask({
      id: 'finding-integration',
      listId,
      title: 'Integration handed off before source finding',
      status: 'ready',
      actorAgentId: 'integrator',
      metadata: {
        workspaceId,
        assignedAgentId: 'integrator',
        requiredRoles: ['dev'],
        sourceTaskIds: ['finding-source'],
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })
    service.updateTask({ id: integration.id, status: 'in_progress', actorAgentId: 'integrator' })
    service.updateTask({ id: integration.id, status: 'ready_for_review', actorAgentId: 'integrator' })

    service.createReviewFinding({
      workspaceId,
      taskId: 'finding-source',
      authorAgentId: 'source-reviewer-a',
      severity: 'low',
      category: 'risk',
      title: 'Late source review evidence',
      detail: 'Review evidence recorded after the integration handoff.',
      status: 'accepted',
      blocking: false
    })

    const refreshed = service.getTaskDetail(integration.id)
    assert.ok(refreshed)
    assert.deepEqual(refreshed.metadata?.sourceSodActors, {
      implementers: ['source-dev-a'],
      reviewers: ['source-reviewer-a']
    })
    assert.equal(
      collectStageSodExcludedAgentIds(refreshed.metadata, 'ready_for_review').has('source-reviewer-a'),
      true
    )
    assert.equal(
      collectStageSodExcludedAgentIds(refreshed.metadata, 'ready_for_qa').has('source-reviewer-a'),
      true
    )
  } finally {
    await memoryDb.close()
  }
})

test('[postgres] late source reviewers refresh persisted integration exclusions', async () => {
  const memoryDb = await createTestMemoryDb({ dbEngine: 'postgres' })
  const service = new MemoryService(memoryDb, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic,
    schedulerDisabled: true
  })
  const pgWorkspaceId = `${workspaceId}-pg`
  const pgListId = `work::workspace-${pgWorkspaceId}`
  try {
    await service.upsertWorkspaceAsync({ id: pgWorkspaceId, title: 'Integration source SoD PG', paths: ['/tmp/integration-source-sod-pg'] })
    const sourceDev = await service.registerAgentInstance({ workspaceId: pgWorkspaceId, family: 'codex', roles: ['dev'], metadata: { nonTerminal: true } })
    const sourceReviewer = await service.registerAgentInstance({ workspaceId: pgWorkspaceId, family: 'codex', roles: ['reviewer', 'qa'], metadata: { nonTerminal: true } })
    const integrator = await service.registerAgentInstance({ workspaceId: pgWorkspaceId, family: 'codex', roles: ['dev'], metadata: { nonTerminal: true } })

    const source = await service.createTaskAsync({
      listId: pgListId,
      title: 'Late-reviewed PG source',
      status: 'ready',
      actorAgentId: sourceDev.id,
      metadata: {
        workspaceId: pgWorkspaceId,
        assignedAgentId: sourceDev.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })
    await service.updateTaskAsync({ id: source.id, status: 'in_progress', actorAgentId: sourceDev.id })
    await service.updateTaskAsync({ id: source.id, status: 'ready_for_review', actorAgentId: sourceDev.id })

    const integration = await service.createTaskAsync({
      listId: pgListId,
      title: 'PG integration handed off before source review',
      status: 'ready',
      actorAgentId: integrator.id,
      metadata: {
        workspaceId: pgWorkspaceId,
        assignedAgentId: integrator.id,
        requiredRoles: ['dev'],
        sourceTaskIds: [source.id],
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })
    await service.updateTaskAsync({ id: integration.id, status: 'in_progress', actorAgentId: integrator.id })
    await service.updateTaskAsync({ id: integration.id, status: 'ready_for_review', actorAgentId: integrator.id })

    const pool = memoryDb.getAdapter().requirePostgres()
    const originalQuery = pool.query.bind(pool)
    let interleavedUpdate = false
    ;(pool as any).query = async (...args: any[]) => {
      const result = await (originalQuery as any)(...args)
      if (!interleavedUpdate && typeof args[0] === 'string' && args[0].includes("(metadata_json::jsonb -> 'sourceTaskIds') ? $2")) {
        interleavedUpdate = true
        await service.updateTaskAsync({
          id: integration.id,
          actorAgentId: integrator.id,
          metadata: {
            implementationNotes: 'must-survive',
            reviewAssignedAgentId: sourceReviewer.id
          }
        })
        const beforeRefresh = await service.getTaskByIdAsync(integration.id)
        assert.equal(beforeRefresh?.metadata?.implementationNotes, 'must-survive')
        assert.equal(beforeRefresh?.metadata?.reviewAssignedAgentId, sourceReviewer.id)
      }
      return result
    }
    await service.updateTaskAsync({ id: source.id, status: 'review_in_progress', actorAgentId: sourceReviewer.id })
    await service.updateTaskAsync({ id: source.id, status: 'ready_for_qa', actorAgentId: sourceReviewer.id })

    const refreshed = await service.getTaskByIdAsync(integration.id)
    assert.ok(refreshed)
    assert.equal(interleavedUpdate, true)
    assert.equal(refreshed.metadata?.implementationNotes, 'must-survive')
    assert.equal(refreshed.metadata?.reviewAssignedAgentId, undefined)
    assert.equal(
      collectStageSodExcludedAgentIds(refreshed.metadata, 'ready_for_review').has(sourceReviewer.id),
      true
    )
    assert.equal(
      collectStageSodExcludedAgentIds(refreshed.metadata, 'ready_for_qa').has(sourceReviewer.id),
      true
    )
  } finally {
    await memoryDb.close()
  }
})

test('legacy tasks have no inherited exclusions and malformed source references fail clearly', async () => {
  const { memoryDb, service } = await fixture()
  try {
    const legacy = service.createTask({
      id: 'legacy-integration',
      listId,
      title: 'Legacy integration',
      status: 'ready',
      actorAgentId: 'integrator',
      metadata: { workspaceId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    assert.equal(legacy.metadata?.sourceSodActors, undefined)
    assert.equal(satisfiesSeparationOfDuties(legacy as any, 'codex', 'ready_for_review', [], false, 'source-dev-a'), true)

    assert.throws(() => service.createTask({
      id: 'missing-source', listId, title: 'Missing', status: 'ready', actorAgentId: 'integrator',
      metadata: { workspaceId, sourceTaskIds: ['not-found'] }
    }), /Source task not found: not-found/)
    assert.throws(() => service.createTask({
      id: 'duplicate-source', listId, title: 'Duplicate', status: 'ready', actorAgentId: 'integrator',
      metadata: { workspaceId, sourceTaskIds: ['source-a', 'source-a'] }
    }), /must not contain duplicate/)
    assert.throws(() => service.createTask({
      id: 'self-source', listId, title: 'Self', status: 'ready', actorAgentId: 'integrator',
      metadata: { workspaceId, sourceTaskIds: ['self-source'] }
    }), /cannot reference task itself/)
  } finally {
    await memoryDb.close()
  }
})

test('source-only SoD exhaustion leaves the task unassigned and tells the lead once', async () => {
  const { memoryDb, service, db } = await fixture()
  try {
    completeSourceReview(service, 'source-a', 'source-dev-a', 'source-reviewer-a')
    const integration = service.createTask({
      id: 'unassigned-integration',
      listId,
      title: 'Needs independent review',
      status: 'ready',
      actorAgentId: 'integrator',
      metadata: {
        workspaceId,
        sourceTaskIds: ['source-a'],
        requiredRoles: ['dev'],
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })
    const recordRefusal = (service as unknown as {
      recordDispatchRefusalAsync(workspaceId: string, task: TaskRecord, reasonCode: string, notes: string): Promise<void>
    }).recordDispatchRefusalAsync.bind(service)
    await recordRefusal(workspaceId, integration, 'separation_of_duties', 'Only source authors are available')
    await recordRefusal(workspaceId, integration, 'separation_of_duties', 'Only source authors are available')

    const stored = await service.getTaskByIdAsync(integration.id)
    assert.equal(stored?.metadata?.assignedAgentId, undefined)
    const rows = db.prepare(`
      SELECT content, metadata_json AS metadataJson
      FROM messages
      WHERE session_id = ?
    `).all(`workspace/${workspaceId}/lead`) as Array<{ content: string; metadataJson: string }>
    const notices = rows.filter((row) => JSON.parse(row.metadataJson).kind === 'dispatch_sod_exhausted')
    assert.equal(notices.length, 1)
    assert.match(notices[0].content, /remains unassigned/)
    assert.match(notices[0].content, /source-a/)
  } finally {
    await memoryDb.close()
  }
})

function completeSourceQa(service: MemoryService, id: string, qa: string): void {
  service.updateTask({ id, status: 'qa_in_progress', actorAgentId: qa })
  service.addQaResult({ workspaceId, taskId: id, agentId: qa, outcome: 'pass', executedChecks: ['TP'], candidateCommit: 'a'.repeat(40) })
  service.updateTask({ id, status: 'tested', actorAgentId: qa, metadata: { completionPolicy: 'git' } })
}

function registerAgent(db: Awaited<ReturnType<typeof fixture>>['db'], id: string, roles: string[]): void {
  const now = new Date().toISOString()
  db.prepare(`
    INSERT INTO agent_instances (id, workspace_id, family, display_name, role_json, status, registered_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, workspaceId, 'codex', id, JSON.stringify(roles), 'active', now, now)
}

// Task 8f19adef, the live f30b90d7 shape: dev346 implemented the UI source and reviewed the identity
// and telemetry sources, so it was offered review of the combined candidate on a runtime without
// source SoD. gamma implemented three sources; 661 and 348 only ran source QA.
test('f30b90d7 shape: every source implementer and reviewer is excluded, source QA stays eligible', async () => {
  const { memoryDb, service, db } = await fixture()
  try {
    for (const [id, roles] of [
      ['dev346', ['dev', 'reviewer', 'qa']], ['gamma', ['dev', 'backend_dev']], ['beta661', ['reviewer', 'qa']],
      ['alpha348', ['reviewer', 'qa']], ['ui-reviewer', ['reviewer']], ['pane-reviewer', ['reviewer']]
    ] as const) registerAgent(db, id, [...roles])
    completeSourceReview(service, 'ui-staging', 'dev346', 'ui-reviewer')
    completeSourceQa(service, 'ui-staging', 'alpha348')
    completeSourceReview(service, 'identity', 'gamma', 'dev346')
    completeSourceQa(service, 'identity', 'beta661')
    completeSourceReview(service, 'telemetry', 'gamma', 'dev346')
    completeSourceQa(service, 'telemetry', 'beta661')
    completeSourceReview(service, 'pane', 'gamma', 'pane-reviewer')
    completeSourceQa(service, 'pane', 'dev346')

    const integration = service.createTask({
      id: 'staging-2', listId, title: 'Combine four candidates', status: 'ready', actorAgentId: 'gamma',
      metadata: {
        workspaceId, assignedAgentId: 'gamma', requiredRoles: ['dev'],
        sourceTaskIds: ['ui-staging', 'identity', 'telemetry', 'pane'], acceptanceCriteria: ['AC'], testPlan: ['TP']
      }
    })
    assert.deepEqual(integration.metadata?.sourceSodActors, {
      implementers: ['dev346', 'gamma'],
      reviewers: ['dev346', 'pane-reviewer', 'ui-reviewer']
    })
    for (const stage of ['ready_for_review', 'ready_for_qa'] as const) {
      for (const author of ['dev346', 'gamma', 'ui-reviewer', 'pane-reviewer']) {
        assert.equal(satisfiesSeparationOfDuties(integration as any, 'codex', stage, [], false, author), false, `${author} at ${stage}`)
      }
      for (const qaOnly of ['beta661', 'alpha348']) {
        assert.equal(satisfiesSeparationOfDuties(integration as any, 'codex', stage, [], false, qaOnly), true, `${qaOnly} at ${stage}`)
      }
    }
    service.updateTask({ id: integration.id, status: 'in_progress', actorAgentId: 'gamma' })
    const handedOff = service.updateTask({
      id: integration.id, status: 'ready_for_review', actorAgentId: 'gamma', metadata: { assignedAgentId: 'dev346' }
    })
    assert.equal(handedOff.metadata?.assignedAgentId, undefined, 'a direct pin to a source author is neutralized')
    assert.throws(
      () => service.updateTask({ id: integration.id, status: 'review_in_progress', actorAgentId: 'dev346' }),
      /cannot review integration task.*source task/
    )
    service.updateTask({ id: integration.id, status: 'review_in_progress', actorAgentId: 'beta661' })
  } finally {
    await memoryDb.close()
  }
})

test('an integration task whose source ids were archived recovers by writing sourceTaskIds on update', async () => {
  const { memoryDb, service } = await fixture()
  try {
    completeSourceReview(service, 'source-a', 'source-dev-a', 'source-reviewer-a')
    const legacy = service.createTask({
      id: 'archived-integration', listId, title: 'Created before the field was in the contract', status: 'ready',
      actorAgentId: 'integrator', metadata: { workspaceId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    assert.equal(satisfiesSeparationOfDuties(legacy as any, 'codex', 'ready_for_review', [], false, 'source-dev-a'), true)
    const updated = service.updateTask({ id: legacy.id, actorAgentId: 'integrator', metadata: { sourceTaskIds: ['source-a'] } })
    assert.deepEqual(updated.metadata?.sourceTaskIds, ['source-a'])
    assert.deepEqual(updated.metadata?.sourceSodActors, { implementers: ['source-dev-a'], reviewers: ['source-reviewer-a'] })
    const stored = await service.getTaskByIdAsync(legacy.id)
    assert.deepEqual(stored?.metadata?.sourceTaskIds, ['source-a'], 'the field lives on the row, not only in history')
    assert.equal(satisfiesSeparationOfDuties(stored as any, 'codex', 'ready_for_review', [], false, 'source-dev-a'), false)
  } finally {
    await memoryDb.close()
  }
})

test('sourceTaskIds is bounded', async () => {
  const { memoryDb, service } = await fixture()
  try {
    assert.throws(() => service.createTask({
      id: 'too-many-sources', listId, title: 'Too many', status: 'ready', actorAgentId: 'integrator',
      metadata: { workspaceId, sourceTaskIds: Array.from({ length: 33 }, (_, index) => `source-${index}`) }
    }), /at most 32/)
  } finally {
    await memoryDb.close()
  }
})
