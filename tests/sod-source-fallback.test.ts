import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { MemoryService, type TaskRecord } from '../src/core/service.js'
import { collectStageSodExcludedAgentIds, satisfiesSeparationOfDuties } from '../src/core/dispatcher/dispatch.js'
import { sodExcludedAgentIds } from '../src/core/attention.js'
import { selectRoleReadyWakeCandidate, unclaimedSodFallbackRetirementReason } from '../src/core/scheduler-wake.js'
import { classifyStageSodConflict, violatesStageSeparationOfDuties } from '../src/core/task-stage-routing.js'
import {
  readSodSourceFallbackAuthorization,
  readSodSourceFallbackSelection,
  SOD_SOURCE_FALLBACK_AUTHORIZATION_TTL_MS,
  withoutSodSourceFallbackSelection,
  withSodSourceFallbackSelection,
  type SodSourceFallbackSelection
} from '../src/core/sod-source-fallback.js'
import { createTestMemoryDb } from './support/memory-db.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'

const workspaceId = 'ws-sod-source-fallback'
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
const REASON = 'no independent reviewer is online; operator accepted source-provenance fallback'

async function fixture() {
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-sod-fallback-'))
  const memoryDb = await createTestMemoryDb()
  const originalClose = memoryDb.close.bind(memoryDb)
  memoryDb.close = async () => {
    try {
      await originalClose()
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  }
  const service = new MemoryService(memoryDb, {
    dataDir,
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
  `).run(workspaceId, 'SoD source fallback', 'work', 'lead', 'locked', now, now)
  const register = (id: string, roles: string[]) => db.prepare(`
    INSERT INTO agent_instances (id, workspace_id, family, display_name, role_json, status, registered_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, workspaceId, 'codex', id, JSON.stringify(roles), 'active', now, now)
  register('lead', ['lead'])
  register('not-a-lead', ['dev', 'reviewer', 'qa'])
  register('source-dev', ['dev', 'reviewer', 'qa'])
  register('source-reviewer', ['reviewer', 'qa'])
  register('integrator', ['dev', 'reviewer', 'qa'])
  register('independent', ['reviewer', 'qa'])
  return { memoryDb, service, dataDir }
}

function completeSource(service: MemoryService): void {
  service.createTask({
    id: 'source-a',
    listId,
    title: 'Source task',
    status: 'ready',
    actorAgentId: 'source-dev',
    metadata: {
      workspaceId,
      assignedAgentId: 'source-dev',
      requiredRoles: ['dev'],
      acceptanceCriteria: ['AC'],
      testPlan: ['TP']
    }
  })
  service.updateTask({ id: 'source-a', status: 'in_progress', actorAgentId: 'source-dev' })
  service.updateTask({ id: 'source-a', status: 'ready_for_review', actorAgentId: 'source-dev' })
  service.updateTask({ id: 'source-a', status: 'review_in_progress', actorAgentId: 'source-reviewer' })
  service.updateTask({ id: 'source-a', status: 'ready_for_qa', actorAgentId: 'source-reviewer' })
}

function integrationReadyForReview(service: MemoryService): TaskRecord {
  completeSource(service)
  service.createTask({
    id: 'integration',
    listId,
    title: 'Integrate source',
    status: 'ready',
    actorAgentId: 'integrator',
    metadata: {
      workspaceId,
      assignedAgentId: 'integrator',
      requiredRoles: ['dev'],
      sourceTaskIds: ['source-a'],
      acceptanceCriteria: ['AC'],
      testPlan: ['TP']
    }
  })
  service.updateTask({ id: 'integration', status: 'in_progress', actorAgentId: 'integrator' })
  return service.updateTask({ id: 'integration', status: 'ready_for_review', actorAgentId: 'integrator' })
}

function authorize(service: MemoryService, taskId = 'integration'): TaskRecord {
  return service.updateTask({
    id: taskId,
    actorAgentId: 'lead',
    metadata: { routing: { sodSourceFallback: { authorize: true, reason: REASON } } }
  })
}

const wakeAgent = (id: string) => ({
  id,
  family: 'codex',
  roles: ['reviewer', 'qa'],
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
  tmuxSessionName: 'tns-sod-source-fallback',
  tmuxWindowIndex: 1,
  tmuxPaneIndex: pane,
  createdAt: '2026-09-26T00:00:00.000Z',
  updatedAt: '2026-09-26T00:00:00.000Z'
}) as any

function select(task: TaskRecord, ids: string[], extra: Record<string, unknown> = {}) {
  const refusals = new Map<string, string>()
  const candidate = selectRoleReadyWakeCandidate({
    task,
    graph: { list: null, tasks: [task], dependencies: [] },
    workspace: null,
    bindings: ids.map((id, index) => wakeBinding(id, index + 1)),
    agents: ids.map(wakeAgent),
    agentRoutingScores: new Map(ids.map((id) => [id, 3])),
    occupiedAgentIds: new Set(),
    refusals,
    ...extra
  } as any)
  return { candidate, refusals }
}

async function persistSelection(service: MemoryService, task: TaskRecord, selection: SodSourceFallbackSelection): Promise<TaskRecord> {
  const metadata = withSodSourceFallbackSelection({ ...(task.metadata || {}) }, selection)
  const written = await (service as any).writeSchedulerTaskStateAsync(workspaceId, task, { metadata, eventReason: 'test_sod_fallback_selection' })
  assert.ok(written, 'the scheduler-owned write must land')
  return (await service.getTaskByIdAsync(task.id))!
}

test('only an active lead can authorize the fallback, and the authorization is stamped by the server', async () => {
  const { memoryDb, service } = await fixture()
  try {
    const before = Date.now()
    integrationReadyForReview(service)

    assert.throws(
      () => service.updateTask({
        id: 'integration',
        actorAgentId: 'not-a-lead',
        metadata: { routing: { sodSourceFallback: { authorize: true, reason: REASON } } }
      }),
      /Only an active lead may authorize or revoke/
    )
    assert.throws(
      () => service.updateTask({
        id: 'integration',
        actorAgentId: 'lead',
        metadata: { routing: { sodSourceFallback: { authorize: true } } }
      }),
      /must be \{ authorize: true, reason, allowSourceImplementers\?, allowedAgentIds\? \} or null/
    )

    const granted = service.updateTask({
      id: 'integration',
      actorAgentId: 'lead',
      metadata: {
        routing: {
          sodSourceFallback: {
            authorize: true,
            reason: REASON,
            authorizedBy: 'someone-else',
            expiresAt: '2999-01-01T00:00:00.000Z',
            selection: { selectedAgentId: 'source-dev' }
          }
        }
      }
    })
    const authorization = readSodSourceFallbackAuthorization(granted.metadata)
    assert.equal(authorization?.authorizedBy, 'lead', 'the authorizer is the acting lead, not a caller claim')
    assert.equal(authorization?.reason, REASON)
    const ttl = Date.parse(authorization!.expiresAt) - Date.parse(authorization!.authorizedAt)
    assert.equal(ttl, SOD_SOURCE_FALLBACK_AUTHORIZATION_TTL_MS, 'the expiry is server-set')
    assert.ok(Date.parse(authorization!.authorizedAt) >= before - 1000)
    assert.equal(readSodSourceFallbackSelection(granted.metadata), null, 'a caller cannot write a selection')
  } finally {
    await memoryDb.close()
  }
})

test('an unchanged resend of the routing object is a no-op for any agent, and only a lead revokes', async () => {
  const { memoryDb, service } = await fixture()
  try {
    integrationReadyForReview(service)
    const granted = authorize(service)
    const storedRouting = granted.metadata!.routing as Record<string, unknown>

    const resent = service.updateTask({
      id: 'integration',
      actorAgentId: 'not-a-lead',
      metadata: { routing: { ...storedRouting, note: 'resent whole routing object' } }
    })
    assert.deepEqual(
      readSodSourceFallbackAuthorization(resent.metadata),
      readSodSourceFallbackAuthorization(granted.metadata),
      'resending the stored authorization must not fail or change it'
    )
    assert.throws(
      () => service.updateTask({ id: 'integration', actorAgentId: 'not-a-lead', metadata: { routing: { sodSourceFallback: null } } }),
      /Only an active lead may authorize or revoke/
    )
    const revoked = service.updateTask({ id: 'integration', actorAgentId: 'lead', metadata: { routing: { sodSourceFallback: null } } })
    assert.equal(readSodSourceFallbackAuthorization(revoked.metadata), null)
  } finally {
    await memoryDb.close()
  }
})

test('a new task cannot be created pre-authorized', async () => {
  const { memoryDb, service } = await fixture()
  try {
    assert.throws(
      () => service.createTask({
        id: 'seeded',
        listId,
        title: 'Seeded',
        status: 'draft',
        actorAgentId: 'lead',
        metadata: { workspaceId, routing: { sodSourceFallback: { authorize: true, reason: REASON } } }
      }),
      /cannot be set at task creation/
    )
  } finally {
    await memoryDb.close()
  }
})

test('an independent candidate always wins and the fallback is never chosen over it', async () => {
  const { memoryDb, service } = await fixture()
  try {
    integrationReadyForReview(service)
    const task = authorize(service)

    const { candidate } = select(task, ['source-reviewer', 'independent'])
    assert.equal(candidate?.agent.id, 'independent')
    assert.equal(candidate?.sodSourceFallbackSelection, undefined, 'no selection is recorded when an independent agent is eligible')
  } finally {
    await memoryDb.close()
  }
})

test('without authorization the source-only conflict still strands the task', async () => {
  const { memoryDb, service } = await fixture()
  try {
    const task = integrationReadyForReview(service)
    const { candidate, refusals } = select(task, ['source-reviewer', 'source-dev'])
    assert.equal(candidate, null)
    assert.equal(refusals.get('source-reviewer'), 'separation_of_duties')
    assert.equal(refusals.get('source-dev'), 'separation_of_duties')
  } finally {
    await memoryDb.close()
  }
})

test('with authorization and no independent agent a source-only agent is selected with a full audit', async () => {
  const { memoryDb, service } = await fixture()
  try {
    integrationReadyForReview(service)
    const task = authorize(service)

    const { candidate } = select(task, ['source-reviewer', 'source-dev', 'integrator'])
    assert.ok(candidate, 'a source-only agent must be selectable')
    const selection = candidate!.sodSourceFallbackSelection!
    assert.equal(selection.selectedAgentId, 'source-reviewer', 'the default scope reaches source reviewers only')
    assert.equal(candidate!.agent.id, selection.selectedAgentId)
    assert.equal(selection.stage, 'review')
    assert.equal(selection.authorizedBy, 'lead')
    assert.equal(selection.reason, REASON)
    assert.deepEqual(selection.candidateAssessment.independent, [])
    assert.deepEqual(selection.candidateAssessment.sourceOnly, ['source-reviewer'])
    assert.deepEqual(selection.candidateAssessment.hard, ['integrator'], 'the current implementer is a hard conflict, not a fallback candidate')
    assert.equal(selection.candidateAssessment.refused['source-dev'], 'sod_fallback_scope_source_implementer')
    assert.deepEqual(selection.priorParticipation.sourceTaskIds, ['source-a'])
    assert.equal(selection.priorParticipation.implementedSource, false)
    assert.equal(selection.priorParticipation.reviewedSource, true)
    assert.ok(Date.parse(selection.expiresAt) > Date.parse(selection.assessedAt))
  } finally {
    await memoryDb.close()
  }
})

test('the current implementer is never a fallback candidate, even when they are also a source actor', async () => {
  const { memoryDb, service } = await fixture()
  try {
    integrationReadyForReview(service)
    const task = authorize(service)
    // integrator implemented this task; also make them a source actor.
    const bothMetadata = {
      ...(task.metadata || {}),
      sourceSodActors: { implementers: ['source-dev', 'integrator'], reviewers: ['source-reviewer'] }
    }
    const both = { ...task, metadata: bothMetadata } as TaskRecord

    assert.equal(classifyStageSodConflict(bothMetadata, 'ready_for_review', 'integrator'), 'hard')
    assert.equal(classifyStageSodConflict(bothMetadata, 'ready_for_review', 'source-dev'), 'source_only')
    assert.equal(classifyStageSodConflict(bothMetadata, 'ready_for_review', 'independent'), 'independent')

    const { candidate } = select(both, ['integrator'])
    assert.equal(candidate, null, 'the implementer cannot be selected by the fallback')
  } finally {
    await memoryDb.close()
  }
})

test('an expired or revoked authorization stops new selections', async () => {
  const { memoryDb, service } = await fixture()
  try {
    integrationReadyForReview(service)
    const task = authorize(service)

    const afterExpiry = Date.now() + SOD_SOURCE_FALLBACK_AUTHORIZATION_TTL_MS + 60_000
    assert.equal(select(task, ['source-reviewer'], { nowMs: afterExpiry }).candidate, null)
    assert.ok(select(task, ['source-reviewer']).candidate, 'the same task is selectable while the authorization stands')

    const revoked = service.updateTask({ id: 'integration', actorAgentId: 'lead', metadata: { routing: { sodSourceFallback: null } } })
    assert.equal(select(revoked, ['source-reviewer']).candidate, null)
  } finally {
    await memoryDb.close()
  }
})

test('the selected agent can claim and finish the review; other source actors and other stages cannot', async () => {
  const { memoryDb, service } = await fixture()
  try {
    integrationReadyForReview(service)
    const authorized = authorize(service)
    const { candidate } = select(authorized, ['source-reviewer'])
    const selection = candidate!.sodSourceFallbackSelection!
    const task = await persistSelection(service, authorized, selection)

    assert.equal(violatesStageSeparationOfDuties(task.metadata, 'ready_for_review', 'source-reviewer'), null)
    assert.equal(violatesStageSeparationOfDuties(task.metadata, 'review_in_progress', 'source-reviewer'), null)
    assert.equal(violatesStageSeparationOfDuties(task.metadata, 'ready_for_review', 'source-dev'), 'source_actor_review')
    assert.equal(
      violatesStageSeparationOfDuties(task.metadata, 'ready_for_qa', 'source-reviewer'),
      'source_actor_qa',
      'a review selection does not unlock the QA stage'
    )

    assert.throws(
      () => service.updateTask({ id: 'integration', status: 'review_in_progress', actorAgentId: 'source-dev' }),
      /cannot review integration task.*source task/
    )
    service.updateTask({ id: 'integration', status: 'review_in_progress', actorAgentId: 'source-reviewer' })
    const reviewed = service.updateTask({ id: 'integration', status: 'ready_for_qa', actorAgentId: 'source-reviewer' })
    assert.equal(reviewed.status, 'ready_for_qa')
    assert.throws(
      () => service.updateTask({ id: 'integration', status: 'qa_in_progress', actorAgentId: 'source-reviewer' }),
      /cannot (perform QA|self-QA)/,
      'the reviewer of this task never QAs it, fallback or not'
    )
  } finally {
    await memoryDb.close()
  }
})

// Finding 067eadc6: expiry must hold at the claim itself, not only when the scheduler next scans.
const pastIso = (ms: number) => new Date(Date.now() - ms).toISOString()

async function persistFallbackRecord(service: MemoryService, task: TaskRecord, edit: (record: Record<string, any>) => void): Promise<TaskRecord> {
  const metadata = JSON.parse(JSON.stringify(task.metadata || {}))
  edit(metadata.routing.sodSourceFallback)
  const written = await (service as any).writeSchedulerTaskStateAsync(workspaceId, task, { metadata, eventReason: 'test_sod_fallback_selection' })
  assert.ok(written, 'the scheduler-owned write must land')
  return (await service.getTaskByIdAsync(task.id))!
}

test('a lapsed unclaimed selection does not authorize a claim before the next scheduler scan', async () => {
  const { memoryDb, service } = await fixture()
  try {
    integrationReadyForReview(service)
    const authorized = authorize(service)
    const selection = select(authorized, ['source-reviewer']).candidate!.sodSourceFallbackSelection!
    const task = await persistSelection(service, authorized, { ...selection, assessedAt: pastIso(7_200_000), expiresAt: pastIso(3_600_000) })
    assert.equal(violatesStageSeparationOfDuties(task.metadata, 'review_in_progress', 'source-reviewer'), 'source_actor_review')
    assert.throws(
      () => service.updateTask({ id: 'integration', status: 'review_in_progress', actorAgentId: 'source-reviewer' }),
      /cannot review integration task.*source task/
    )
    assert.equal((await service.getTaskByIdAsync('integration'))?.status, 'ready_for_review')
  } finally {
    await memoryDb.close()
  }
})

test('an expired authorization does not let an unexpired unclaimed selection be claimed', async () => {
  const { memoryDb, service } = await fixture()
  try {
    integrationReadyForReview(service)
    const authorized = authorize(service)
    const selected = await persistSelection(service, authorized, select(authorized, ['source-reviewer']).candidate!.sodSourceFallbackSelection!)
    const task = await persistFallbackRecord(service, selected, (record) => { record.authorization.expiresAt = pastIso(1_000) })
    assert.equal(violatesStageSeparationOfDuties(task.metadata, 'review_in_progress', 'source-reviewer'), 'source_actor_review')
    assert.throws(
      () => service.updateTask({ id: 'integration', status: 'review_in_progress', actorAgentId: 'source-reviewer' }),
      /cannot review integration task.*source task/
    )
  } finally {
    await memoryDb.close()
  }
})

test('a review claimed in time finishes after expiry, and the selection ends with its stage', async () => {
  const { memoryDb, service } = await fixture()
  try {
    integrationReadyForReview(service)
    const authorized = authorize(service)
    await persistSelection(service, authorized, select(authorized, ['source-reviewer']).candidate!.sodSourceFallbackSelection!)
    const claimed = service.updateTask({ id: 'integration', status: 'review_in_progress', actorAgentId: 'source-reviewer' })
    assert.ok(readSodSourceFallbackSelection(claimed.metadata)?.claimedAt, 'the claim is stamped by the server')
    const lapsed = await persistFallbackRecord(service, claimed, (record) => {
      record.selection.expiresAt = pastIso(1_000)
      record.authorization.expiresAt = pastIso(1_000)
    })
    assert.equal(violatesStageSeparationOfDuties(lapsed.metadata, 'review_in_progress', 'source-reviewer'), null)
    service.updateTask({ id: 'integration', actorAgentId: 'source-reviewer', metadata: { reviewNote: 'still reviewing' } })
    const sentBack = service.updateTask({ id: 'integration', status: 'changes_required', actorAgentId: 'source-reviewer' })
    assert.equal(readSodSourceFallbackSelection(sentBack.metadata), null, 'leaving the stage ends the selection')

    service.updateTask({ id: 'integration', status: 'in_progress', actorAgentId: 'integrator' })
    service.updateTask({ id: 'integration', status: 'ready_for_review', actorAgentId: 'integrator' })
    assert.throws(
      () => service.updateTask({ id: 'integration', status: 'review_in_progress', actorAgentId: 'source-reviewer' }),
      /cannot review integration task.*source task/,
      'a later cycle needs a new scheduler selection'
    )
  } finally {
    await memoryDb.close()
  }
})

test('a claim by another agent ends an unclaimed selection', async () => {
  const { memoryDb, service } = await fixture()
  try {
    integrationReadyForReview(service)
    const authorized = authorize(service)
    await persistSelection(service, authorized, select(authorized, ['source-reviewer']).candidate!.sodSourceFallbackSelection!)
    const claimed = service.updateTask({ id: 'integration', status: 'review_in_progress', actorAgentId: 'independent' })
    assert.equal(readSodSourceFallbackSelection(claimed.metadata), null)
  } finally {
    await memoryDb.close()
  }
})

test('a selection is ignored without its authorization, for another agent, or once the authorization is gone', async () => {
  const { memoryDb, service } = await fixture()
  try {
    integrationReadyForReview(service)
    const authorized = authorize(service)
    const selection = select(authorized, ['source-reviewer']).candidate!.sodSourceFallbackSelection!
    const task = await persistSelection(service, authorized, selection)
    assert.equal(violatesStageSeparationOfDuties(task.metadata, 'ready_for_review', selection.selectedAgentId), null)

    const routing = { ...(task.metadata!.routing as Record<string, unknown>) }
    const record = { ...(routing.sodSourceFallback as Record<string, unknown>) }
    delete record.authorization
    const withoutAuthorization = { ...task.metadata!, routing: { ...routing, sodSourceFallback: record } }
    assert.equal(
      violatesStageSeparationOfDuties(withoutAuthorization, 'ready_for_review', selection.selectedAgentId),
      'source_actor_review',
      'revoking the authorization revokes the selection'
    )

    const forgedAuthorizer = {
      ...task.metadata!,
      routing: { ...routing, sodSourceFallback: { ...(routing.sodSourceFallback as Record<string, unknown>), selection: { ...selection, authorizedBy: 'someone-else' } } }
    }
    assert.equal(
      violatesStageSeparationOfDuties(forgedAuthorizer, 'ready_for_review', selection.selectedAgentId),
      'source_actor_review',
      'a selection must match the authorization it was made under'
    )

    const hardToo = { ...task.metadata!, lastImplementerAgentId: selection.selectedAgentId }
    assert.equal(
      violatesStageSeparationOfDuties(hardToo, 'ready_for_review', selection.selectedAgentId),
      'implementer_review',
      'a fallback selection never relaxes the current task implementer rule'
    )
  } finally {
    await memoryDb.close()
  }
})

test('the exclusion helpers agree with the claim gate about the selected agent', async () => {
  const { memoryDb, service } = await fixture()
  try {
    integrationReadyForReview(service)
    const authorized = authorize(service)
    const selection = select(authorized, ['source-reviewer']).candidate!.sodSourceFallbackSelection!
    const task = await persistSelection(service, authorized, selection)
    const selected = selection.selectedAgentId
    const other = selected === 'source-reviewer' ? 'source-dev' : 'source-reviewer'

    const excluded = collectStageSodExcludedAgentIds(task.metadata, 'ready_for_review')
    assert.equal(excluded.has(selected), false)
    assert.equal(excluded.has(other), true)
    assert.equal(collectStageSodExcludedAgentIds(task.metadata, 'ready_for_qa').has(selected), true, 'other stages stay excluded')

    assert.equal(satisfiesSeparationOfDuties(task as any, 'codex', 'ready_for_review', [], false, selected), true)
    assert.equal(satisfiesSeparationOfDuties(task as any, 'codex', 'ready_for_review', [], false, other), false)
    assert.equal(satisfiesSeparationOfDuties(task as any, 'codex', 'ready_for_qa', [], false, selected), false)

    assert.equal(sodExcludedAgentIds('reviewer', task.metadata).includes(selected), false)
    assert.equal(sodExcludedAgentIds('reviewer', task.metadata).includes(other), true)
    assert.equal(sodExcludedAgentIds('qa', task.metadata).includes(selected), true)
  } finally {
    await memoryDb.close()
  }
})

test('an unclaimed selection is retired when it lapses or when an independent agent becomes eligible', async () => {
  const { memoryDb, service } = await fixture()
  try {
    integrationReadyForReview(service)
    const authorized = authorize(service)
    const selection = select(authorized, ['source-reviewer']).candidate!.sodSourceFallbackSelection!
    const task = await persistSelection(service, authorized, selection)
    const base = {
      task,
      graph: { list: null, tasks: [task], dependencies: [] },
      workspace: null,
      occupiedAgentIds: new Set<string>(),
      agentRoutingScores: new Map([['source-reviewer', 3], ['independent', 3]])
    } as any

    assert.equal(
      unclaimedSodFallbackRetirementReason({
        ...base,
        bindings: [wakeBinding('source-reviewer', 1)],
        agents: [wakeAgent('source-reviewer')]
      }),
      null,
      'with nobody independent the selection stands'
    )
    assert.equal(
      unclaimedSodFallbackRetirementReason({
        ...base,
        bindings: [wakeBinding('source-reviewer', 1), wakeBinding('independent', 2)],
        agents: [wakeAgent('source-reviewer'), wakeAgent('independent')]
      }),
      'independent_candidate_available'
    )
    assert.equal(
      unclaimedSodFallbackRetirementReason({
        ...base,
        bindings: [wakeBinding('source-reviewer', 1)],
        agents: [wakeAgent('source-reviewer')],
        nowMs: Date.parse(selection.expiresAt) + 1
      }),
      'selection_lapsed'
    )

    const stripped = withoutSodSourceFallbackSelection(task.metadata!)
    assert.equal(readSodSourceFallbackSelection(stripped), null)
    assert.ok(readSodSourceFallbackAuthorization(stripped), 'retiring a selection keeps the authorization')
  } finally {
    await memoryDb.close()
  }
})

test('the scheduler assignment stores the selection, tells the lead, and lets only the selected agent claim', async () => {
  const { memoryDb, service } = await fixture()
  try {
    integrationReadyForReview(service)
    const authorized = authorize(service)
    const selected = select(authorized, ['source-reviewer']).candidate!
    const agentRecord = (await (service as any).getAgentInstanceByIdAsync('source-reviewer'))!
    // A live terminal binding is not what this checks; make the agent dispatchable directly.
    ;(service as any).getDispatchableAgentsAsync = async () => ({ dispatchable: [agentRecord], diagnostics: [] })

    const assigned = await (service as any).assignTaskForIdleWakeAsync(
      workspaceId,
      authorized,
      selected.agent,
      'test fallback assignment',
      selected.sodSourceFallbackSelection
    ) as TaskRecord
    assert.ok(assigned)
    const stored = (await service.getTaskByIdAsync('integration'))!
    assert.equal(stored.metadata?.assignedAgentId, 'source-reviewer')
    assert.equal(readSodSourceFallbackSelection(stored.metadata)?.selectedAgentId, 'source-reviewer')
    assert.ok(readSodSourceFallbackAuthorization(stored.metadata), 'the authorization is kept beside the selection')

    const rows = (memoryDb.raw() as any).prepare(
      `SELECT metadata_json AS metadataJson FROM messages WHERE session_id = ?`
    ).all(`workspace/${workspaceId}/lead`) as Array<{ metadataJson: string }>
    const notices = rows.map((row) => JSON.parse(row.metadataJson)).filter((meta) => meta.kind === 'sod_source_fallback_selected')
    assert.equal(notices.length, 1)
    assert.equal(notices[0].selectedAgentId, 'source-reviewer')
    assert.equal(notices[0].authorizedBy, 'lead')

    assert.throws(
      () => service.updateTask({ id: 'integration', status: 'review_in_progress', actorAgentId: 'source-dev' }),
      /cannot review integration task.*source task/
    )
    assert.equal(
      service.updateTask({ id: 'integration', status: 'review_in_progress', actorAgentId: 'source-reviewer' }).status,
      'review_in_progress'
    )
  } finally {
    await memoryDb.close()
  }
})

test('assigning an independent agent retires a leftover selection for someone else', async () => {
  const { memoryDb, service } = await fixture()
  try {
    integrationReadyForReview(service)
    const authorized = authorize(service)
    const selection = select(authorized, ['source-reviewer']).candidate!.sodSourceFallbackSelection!
    const withSelection = await persistSelection(service, authorized, selection)
    const independent = (await (service as any).getAgentInstanceByIdAsync('independent'))!
    ;(service as any).getDispatchableAgentsAsync = async () => ({ dispatchable: [independent], diagnostics: [] })

    await (service as any).assignTaskForIdleWakeAsync(workspaceId, withSelection, independent, 'independent agent became eligible')
    const stored = (await service.getTaskByIdAsync('integration'))!
    assert.equal(stored.metadata?.assignedAgentId, 'independent')
    assert.equal(readSodSourceFallbackSelection(stored.metadata), null, 'the stale selection does not outlive the routing it described')
    assert.equal(violatesStageSeparationOfDuties(stored.metadata, 'ready_for_review', selection.selectedAgentId), 'source_actor_review')
  } finally {
    await memoryDb.close()
  }
})

test('[postgres] authorization, selection and claim agree on the async update path', async (t) => {
  const probe = new pg.Pool({ host: 'localhost', port: 5432, database: 'codorq-test', ssl: false, connectionTimeoutMillis: 2000 })
  try {
    await probe.query('SELECT 1')
  } catch (error) {
    const errors = error instanceof AggregateError ? error.errors : [error]
    if (errors.length > 0 && errors.every((entry: { code?: string }) => ['ECONNREFUSED', 'ENOTFOUND', '3D000'].includes(entry?.code || ''))) {
      t.skip('requires reachable localhost:5432 PostgreSQL with a codorq-test database')
      return
    }
    throw error
  } finally {
    await probe.end()
  }

  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-sod-fallback-pg-'))
  const memoryDb = await createTestMemoryDb({ dbEngine: 'postgres' })
  const originalClose = memoryDb.close.bind(memoryDb)
  memoryDb.close = async () => {
    try {
      await originalClose()
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  }
  const service = new MemoryService(memoryDb, {
    dataDir,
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
    await service.upsertWorkspaceAsync({ id: pgWorkspaceId, title: 'SoD source fallback PG', paths: ['/tmp/sod-source-fallback-pg'] })
    const register = (roles: string[]) =>
      service.registerAgentInstance({ workspaceId: pgWorkspaceId, family: 'codex', roles: roles as any, metadata: { nonTerminal: true } })
    const lead = await register(['lead'])
    const sourceDev = await register(['dev', 'reviewer', 'qa'])
    const sourceReviewer = await register(['reviewer', 'qa'])
    const integrator = await register(['dev', 'reviewer', 'qa'])

    const source = await service.createTaskAsync({
      listId: pgListId,
      title: 'PG source',
      status: 'ready',
      actorAgentId: sourceDev.id,
      metadata: { workspaceId: pgWorkspaceId, assignedAgentId: sourceDev.id, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    await service.updateTaskAsync({ id: source.id, status: 'in_progress', actorAgentId: sourceDev.id })
    await service.updateTaskAsync({ id: source.id, status: 'ready_for_review', actorAgentId: sourceDev.id })
    await service.updateTaskAsync({ id: source.id, status: 'review_in_progress', actorAgentId: sourceReviewer.id })
    await service.updateTaskAsync({ id: source.id, status: 'ready_for_qa', actorAgentId: sourceReviewer.id })

    const integration = await service.createTaskAsync({
      listId: pgListId,
      title: 'PG integration',
      status: 'ready',
      actorAgentId: integrator.id,
      metadata: { workspaceId: pgWorkspaceId, assignedAgentId: integrator.id, requiredRoles: ['dev'], sourceTaskIds: [source.id], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    await service.updateTaskAsync({ id: integration.id, status: 'in_progress', actorAgentId: integrator.id })
    await service.updateTaskAsync({ id: integration.id, status: 'ready_for_review', actorAgentId: integrator.id })

    await assert.rejects(
      service.updateTaskAsync({
        id: integration.id,
        actorAgentId: integrator.id,
        metadata: { routing: { sodSourceFallback: { authorize: true, reason: REASON } } }
      }),
      /Only an active lead may authorize or revoke/
    )
    const authorized = await service.updateTaskAsync({
      id: integration.id,
      actorAgentId: lead.id,
      metadata: { routing: { sodSourceFallback: { authorize: true, reason: REASON } } }
    })
    assert.equal(readSodSourceFallbackAuthorization(authorized.metadata)?.authorizedBy, lead.id)

    const ids = [sourceReviewer.id, sourceDev.id, integrator.id]
    const { candidate } = select(authorized, ids)
    assert.ok(candidate, 'a source-only agent is selected when nobody is independent')
    const selection = candidate!.sodSourceFallbackSelection!
    assert.deepEqual(selection.candidateAssessment.hard, [integrator.id])
    await (service as any).writeSchedulerTaskStateAsync(pgWorkspaceId, authorized, {
      metadata: withSodSourceFallbackSelection({ ...(authorized.metadata || {}) }, selection),
      eventReason: 'test_sod_fallback_selection'
    })

    const selected = (await service.getTaskByIdAsync(integration.id))!
    const lapsedMetadata = JSON.parse(JSON.stringify(selected.metadata))
    lapsedMetadata.routing.sodSourceFallback.selection.expiresAt = new Date(Date.now() - 1_000).toISOString()
    await (service as any).writeSchedulerTaskStateAsync(pgWorkspaceId, selected, { metadata: lapsedMetadata, eventReason: 'test_sod_fallback_selection' })
    await assert.rejects(
      service.updateTaskAsync({ id: integration.id, status: 'review_in_progress', actorAgentId: selection.selectedAgentId }),
      /cannot review integration task.*source task/,
      'a lapsed unclaimed selection is refused at the claim, before any scheduler scan'
    )
    const lapsed = (await service.getTaskByIdAsync(integration.id))!
    await (service as any).writeSchedulerTaskStateAsync(pgWorkspaceId, lapsed, { metadata: selected.metadata, eventReason: 'test_sod_fallback_selection' })

    const other = selection.selectedAgentId === sourceReviewer.id ? sourceDev.id : sourceReviewer.id
    await assert.rejects(
      service.updateTaskAsync({ id: integration.id, status: 'review_in_progress', actorAgentId: other }),
      /cannot review integration task.*source task/
    )
    const claimed = await service.updateTaskAsync({ id: integration.id, status: 'review_in_progress', actorAgentId: selection.selectedAgentId })
    assert.equal(claimed.status, 'review_in_progress')
    assert.equal(readSodSourceFallbackSelection(claimed.metadata)?.selectedAgentId, selection.selectedAgentId)
    assert.ok(readSodSourceFallbackSelection(claimed.metadata)?.claimedAt)
    const claimedMetadata = JSON.parse(JSON.stringify(claimed.metadata))
    claimedMetadata.routing.sodSourceFallback.selection.expiresAt = new Date(Date.now() - 1_000).toISOString()
    claimedMetadata.routing.sodSourceFallback.authorization.expiresAt = new Date(Date.now() - 1_000).toISOString()
    await (service as any).writeSchedulerTaskStateAsync(pgWorkspaceId, claimed, { metadata: claimedMetadata, eventReason: 'test_sod_fallback_selection' })
    const finished = await service.updateTaskAsync({ id: integration.id, status: 'changes_required', actorAgentId: selection.selectedAgentId })
    assert.equal(readSodSourceFallbackSelection(finished.metadata), null, 'the claimed review finishes and the selection ends with it')
  } finally {
    await memoryDb.close()
  }
})
