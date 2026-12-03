import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { isReviewFindingNonBlocking } from '../src/core/finding-routing.js'
import type { ReviewFindingRecord } from '../src/core/findings.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'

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

async function setup(suffix: string) {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    wakeLeadDebounceMs: 5
  })
  const workspaceId = `ws-finding-blocking-${suffix}`
  const listId = `work::workspace-${workspaceId}`
  service.upsertWorkspace({ id: workspaceId, title: 'Finding blocking', paths: [`/tmp/${workspaceId}`] })
  const dev = await service.registerAgentInstance({ workspaceId, family: 'human', roles: ['dev'] })
  const reviewer = await service.registerAgentInstance({ workspaceId, family: 'human', roles: ['reviewer'] })
  return { db, service, workspaceId, listId, dev, reviewer }
}

function createReviewingTask(service: MemoryService, listId: string, workspaceId: string, devId: string, reviewerId: string) {
  const task = service.createTask({
    listId,
    title: 'Implementation under review',
    status: 'ready',
    actorAgent: 'human',
    metadata: {
      workspaceId,
      assignedAgentId: devId,
      requiredRoles: ['dev'],
      acceptanceCriteria: ['AC'],
      testPlan: ['TP']
    }
  })
  service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: devId })
  service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: devId })
  return service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewerId })
}

function finding(over: Partial<ReviewFindingRecord>): ReviewFindingRecord {
  return {
    id: 'f1',
    workspaceId: 'ws',
    taskId: 't1',
    authorAgentId: 'a1',
    severity: 'medium',
    category: 'design',
    title: 'Title',
    detail: 'Detail',
    status: 'open',
    createdAt: '2026-08-16T00:00:00.000Z',
    updatedAt: '2026-08-16T00:00:00.000Z',
    ...over
  }
}

test('an explicit blocking flag overrides the severity/category heuristic in both directions', () => {
  // The exact shape that misrouted a P0 in codorq-runtime on 2026-08-16: a medium
  // design follow-up the reviewer explicitly considered non-blocking.
  assert.equal(
    isReviewFindingNonBlocking(finding({ severity: 'medium', category: 'design', blocking: false })),
    true
  )
  // And the reverse: a shape the heuristic would have spared, explicitly marked blocking.
  assert.equal(
    isReviewFindingNonBlocking(finding({
      severity: 'low',
      category: 'risk',
      detail: 'Non-blocking follow-up',
      blocking: true
    })),
    false
  )
})

test('findings without the flag keep the previous heuristic behaviour exactly', () => {
  // Unchanged: low + risk + phrase => spared.
  assert.equal(
    isReviewFindingNonBlocking(finding({ severity: 'low', category: 'risk', detail: 'Residual risk only' })),
    true
  )
  // Unchanged: the literal word "Non-blocking" does NOT save a medium/design finding
  // when no explicit flag is set. This is the trap the task was filed on, and it is
  // deliberately preserved for rows that predate the flag.
  assert.equal(
    isReviewFindingNonBlocking(finding({ severity: 'medium', category: 'design', detail: 'Non-blocking. A follow-up.' })),
    false
  )
  // Unchanged: a closed finding never blocks.
  assert.equal(isReviewFindingNonBlocking(finding({ status: 'accepted' })), true)
})

test('blocking round-trips through create, read and update', async () => {
  const { db, service, workspaceId, listId, dev, reviewer } = await setup('roundtrip')
  try {
    const task = createReviewingTask(service, listId, workspaceId, dev.id, reviewer.id)

    const created = service.createReviewFinding({
      workspaceId,
      taskId: task.id,
      authorAgentId: reviewer.id,
      severity: 'medium',
      category: 'design',
      title: 'Follow-up worth doing later',
      detail: 'Not a defect in this change.',
      blocking: false
    })
    assert.equal(created.blocking, false)

    const listed = service.listReviewFindings(workspaceId, { taskId: task.id })
    assert.equal(listed.find((entry) => entry.id === created.id)?.blocking, false)

    const flipped = service.updateReviewFinding({ id: created.id, blocking: true })
    assert.equal(flipped.blocking, true)

    // Omitting the field on update must preserve it, not silently clear it.
    const untouched = service.updateReviewFinding({ id: created.id, title: 'Renamed' })
    assert.equal(untouched.blocking, true)
    assert.equal(untouched.title, 'Renamed')
  } finally {
    await db.close()
  }
})

test('a finding with no blocking flag reads back as undefined, not false', async () => {
  const { db, service, workspaceId, listId, dev, reviewer } = await setup('absent')
  try {
    const task = createReviewingTask(service, listId, workspaceId, dev.id, reviewer.id)
    const created = service.createReviewFinding({
      workspaceId,
      taskId: task.id,
      authorAgentId: reviewer.id,
      severity: 'high',
      category: 'bug',
      title: 'Real defect',
      detail: 'Must be fixed.'
    })
    // The distinction matters: undefined means "the author did not say" and must fall
    // through to the heuristic, while false would mean "the author said it is fine".
    assert.equal(created.blocking, undefined)
    assert.equal(isReviewFindingNonBlocking(created), false)
  } finally {
    await db.close()
  }
})

/**
 * Finding c37f6b3e. createReviewFinding dedups by (author, title, workspace, task) and
 * upserts into the existing row. That path forwarded severity/category/detail/etc but
 * NOT blocking, so an author who filed the same finding again with an explicit
 * decision had it silently dropped and fell back to the heuristic - the same failure
 * this task removes, just on the second create rather than the first.
 */
test('a deduplicated create still carries an explicit blocking decision', async () => {
  const { db, service, workspaceId, listId, dev, reviewer } = await setup('dedup')
  try {
    const task = createReviewingTask(service, listId, workspaceId, dev.id, reviewer.id)
    const args = {
      workspaceId,
      taskId: task.id,
      authorAgentId: reviewer.id,
      severity: 'medium' as const,
      category: 'design' as const,
      title: 'Same title, filed twice',
      detail: 'First pass, no opinion recorded.'
    }

    const first = service.createReviewFinding(args)
    assert.equal(first.blocking, undefined)
    assert.equal(first.upserted, true)

    // Same title => dedup into the same row, now with an explicit decision.
    const second = service.createReviewFinding({
      ...args,
      detail: 'Second pass: this is an accepted follow-up.',
      blocking: false
    })
    assert.equal(second.id, first.id, 'deduped into the same finding')
    assert.equal(second.upserted, false)
    assert.equal(second.blocking, false, 'the explicit decision must survive the dedup path')
    assert.equal(isReviewFindingNonBlocking(second), true)

    // And the reverse direction, so the forwarding is not one-way.
    const third = service.createReviewFinding({ ...args, blocking: true })
    assert.equal(third.blocking, true)

    // Omitting it on a later dedup preserves the stored value rather than clearing it.
    const fourth = service.createReviewFinding({ ...args, detail: 'No opinion this time.' })
    assert.equal(fourth.blocking, true)
  } finally {
    await db.close()
  }
})

/**
 * The end-to-end failure the task was filed on: a reviewer records an honest
 * follow-up and their ACCEPT verdict is inverted for them.
 */
test('a non-blocking finding does not reroute the task, while a blocking one still does', async () => {
  const { db, service, workspaceId, listId, dev, reviewer } = await setup('routing')
  try {
    const nonBlockingTask = createReviewingTask(service, listId, workspaceId, dev.id, reviewer.id)
    service.createReviewFinding({
      workspaceId,
      taskId: nonBlockingTask.id,
      authorAgentId: reviewer.id,
      severity: 'medium',
      category: 'design',
      title: 'Worth improving later',
      detail: 'The change under review is correct; this is a follow-up.',
      blocking: false
    })

    await (service as any).routeActionableOpenFindingsForWorkspaceAsync(workspaceId, listId)

    const notRerouted = await service.getTaskByIdAsync(nonBlockingTask.id)
    assert.equal(notRerouted?.status, 'review_in_progress', 'the reviewer keeps the task and their verdict')
    assert.notEqual(notRerouted?.metadata?.assignedAgentId, dev.id, 'and it is not handed back to the implementer')

    // The reviewer can now actually reach the verdict they intended.
    const accepted = service.updateTask({
      id: nonBlockingTask.id,
      status: 'ready_for_qa',
      actorAgentId: reviewer.id
    })
    assert.equal(accepted.status, 'ready_for_qa')

    // Control: a genuinely blocking finding must still reroute, or this change would
    // have disabled review enforcement rather than corrected it.
    const blockingTask = createReviewingTask(service, listId, workspaceId, dev.id, reviewer.id)
    service.createReviewFinding({
      workspaceId,
      taskId: blockingTask.id,
      authorAgentId: reviewer.id,
      severity: 'medium',
      category: 'bug',
      title: 'Missing guard',
      detail: 'Must be fixed before QA.',
      blocking: true
    })

    await (service as any).routeActionableOpenFindingsForWorkspaceAsync(workspaceId, listId)

    const rerouted = await service.getTaskByIdAsync(blockingTask.id)
    assert.equal(rerouted?.status, 'changes_required')
    assert.equal(rerouted?.metadata?.assignedAgentId, dev.id)
  } finally {
    await db.close()
  }
})
