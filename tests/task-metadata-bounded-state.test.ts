process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { MemoryService } from '../src/core/service.js'
import type Database from 'better-sqlite3'
import {
  TASK_METADATA_ARCHIVED_EVENT,
  TASK_METADATA_HISTORY_EVENT,
  TASK_STATE_KEYS,
  partitionTaskMetadata
} from '../src/core/task-metadata-contract.js'
import { compactLegacyTaskMetadata } from '../src/db/task-metadata-compaction.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { testFixturePath } from './support/fixture-paths.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'
import { defaultTmuxRunner } from '../src/terminal/tmux-orchestrator.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'

test('pending finding restoration remains current task state during metadata partitioning', () => {
  const pending = { reason: 'task_changed_since_finding_route', at: '2026-10-30T10:00:00.000Z' }
  const result = partitionTaskMetadata({ openFindingRestorationPending: pending }, '2026-10-30T10:00:01.000Z')
  assert.deepEqual(result.state.openFindingRestorationPending, pending)
  assert.equal(result.history.openFindingRestorationPending, undefined)
})

const semanticDisabled: SemanticRuntimeConfig = {
  enabled: false, provider: 'local-hash', model: 'local-hash-v1', dims: 384,
  minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000
}

// Row budget for one task's serialized metadata. The pre-contract live maximum was 43 KB and the
// p95 was 11.6 KB; a closed key set with overwrite semantics has to stay well under that no matter
// how many review/fix cycles a task goes through.
const ROW_BUDGET_BYTES = 8000

interface ServiceFixture {
  service: MemoryService
  wsId: string
  listId: string
  agentId: string
  raw: Database.Database
}

async function withService(fn: (fixture: ServiceFixture) => Promise<void>) {
  const db = await createTestMemoryDb()
  const provider = providerProcessFixture()
  const service = new MemoryService(db, {
    dataDir: testFixturePath('task-metadata-bounded-state', randomUUID()),
    redactSensitive: false, namespace: 'work', policy: 'default',
    sensitivity: 'private', semantic: semanticDisabled,
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: (args) => provider.evidence(args) ?? defaultTmuxRunner(args)
  })
  const wsId = 'ws-bounded'
  service.upsertWorkspace({ id: wsId, title: 'Bounded', paths: ['/tmp/ws-bounded'] })
  const listId = `work::workspace-${wsId}`
  const agent = await service.registerAgentInstance({
    workspaceId: wsId, family: 'claude', roles: ['dev', 'reviewer', 'qa'], sessionId: 'sess-bounded'
  })
  provider.declare({ id: '%900001', session: 'tns-codorq-bounded', index: 1, family: 'claude' })
  await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: agent.id, sessionId: 'sess-bounded', primaryPaneId: '%900001' })
  try {
    await fn({ service, wsId, listId, agentId: agent.id, raw: db.getAdapter().requireSqlite() })
  } finally {
    await db.close()
  }
}

const narrativeCycle = (cycle: number) => ({
  [`reviewCycle${cycle}`]: { verdict: 'changes_required', notes: 'n'.repeat(300) },
  [`fixCycle${cycle}`]: { summary: 'f'.repeat(300), changedFiles: ['src/a.ts', 'src/b.ts'] },
  [`ac4FixEvidence${cycle}`]: 'e'.repeat(200)
})

test('contract: non-contract keys are classified as history and state keys are retained', () => {
  const partition = partitionTaskMetadata({
    workspaceId: 'ws-1',
    requiredRoles: ['dev'],
    acceptanceCriteria: ['keep me'],
    routing: { assignedAgentId: 'a-1' },
    reviewCycle3: { notes: 'long prose' },
    exitCriteriaForReReview: 'more prose'
  }, '2026-08-03T10:00:00.000Z')

  assert.deepEqual(Object.keys(partition.history).sort(), ['exitCriteriaForReReview', 'reviewCycle3'])
  assert.equal(partition.state.workspaceId, 'ws-1')
  assert.deepEqual(partition.state.acceptanceCriteria, ['keep me'])
  assert.deepEqual(partition.state.routing, { assignedAgentId: 'a-1' })
  assert.equal(partition.state.reviewCycle3, undefined)
})

test('contract: the carve-out keys a design-only audit is routed by survive a write', () => {
  const partition = partitionTaskMetadata({
    workspaceId: 'ws-1',
    designOnly: true,
    implementationForbidden: true,
    deliverable: 'findings',
    deliverableFindingIds: ['f-1', 'f-2']
  }, '2026-08-06T10:00:00.000Z')

  assert.deepEqual(partition.history, {})
  assert.equal(partition.state.designOnly, true)
  assert.equal(partition.state.implementationForbidden, true)
  assert.equal(partition.state.deliverable, 'findings')
  assert.deepEqual(partition.state.deliverableFindingIds, ['f-1', 'f-2'])
})

test('contract: the lead backlog checkpoint keys written beside candidateTaskIds/preparableTaskIds survive a write (task 538076bb)', () => {
  // src/core/service.ts:5312 and :5344 write these three keys together with
  // candidateTaskIds/preparableTaskIds on every lead checkpoint create/refresh. Two of the five
  // were allowlisted and three were not, so the checkpoint silently lost the very state
  // (threshold, executable count, refresh time) that makes it self-explanatory to a reader who
  // never opens task history. Pinned directly so a future key written beside these cannot be
  // silently archived again without this test catching it.
  const partition = partitionTaskMetadata({
    workspaceId: 'ws-1',
    kind: 'ready_backlog_checkpoint',
    candidateTaskIds: ['t-1', 't-2'],
    preparableTaskIds: ['t-1'],
    readyExecutableCount: 1,
    readyLowWatermark: 2,
    checkpointRefreshedAt: '2026-08-06T10:00:00.000Z'
  }, '2026-08-06T10:00:00.000Z')

  assert.deepEqual(partition.history, {})
  assert.equal(partition.state.readyExecutableCount, 1)
  assert.equal(partition.state.readyLowWatermark, 2)
  assert.equal(partition.state.checkpointRefreshedAt, '2026-08-06T10:00:00.000Z')
})

test('contract: the history pointer stays bounded while archived event count keeps increasing', () => {
  let metadata: Record<string, unknown> = { workspaceId: 'ws-1' }
  for (let cycle = 0; cycle < 60; cycle++) {
    const partition = partitionTaskMetadata({ ...metadata, ...narrativeCycle(cycle) }, `2026-08-03T10:00:${String(cycle).padStart(2, '0')}.000Z`)
    metadata = partition.state
  }
  const ref = metadata.historyRef as { archivedEvents: number; archivedKeys: string[] }
  assert.equal(ref.archivedEvents, 60)
  assert.ok(ref.archivedKeys.length <= 40, `archivedKeys must stay bounded, got ${ref.archivedKeys.length}`)
  assert.ok(Buffer.byteLength(JSON.stringify(metadata), 'utf-8') < 2000, 'pointer-only state must stay small')
})

test('contract: every documented state key group is part of the closed set', () => {
  for (const key of ['acceptanceCriteria', 'testPlan', 'routing', 'assignedAgentId', 'execution', 'blockedReason', 'evidence', 'handoff', 'historyRef', 'assignmentRecoverySodBlocked']) {
    assert.ok(TASK_STATE_KEYS.has(key), `${key} must be part of the state contract`)
  }
  for (const key of ['reviewCycle2', 'fixCycle3', 'implementationEvidence', 'reviewSummary', 'qaEvidence']) {
    assert.ok(!TASK_STATE_KEYS.has(key), `${key} is append-only history and must not be a state key`)
  }
})

test('repeated transitions do not grow the task row and archived evidence stays queryable', async () => {
  await withService(async ({ service, wsId, listId, agentId }) => {
    const task = service.createTask({
      listId,
      title: 'Bounded growth over repeated review cycles',
      status: 'ready',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        assignedAgentId: agentId,
        acceptanceCriteria: ['Stays bounded'],
        testPlan: ['Repeated transitions']
      }
    })

    const sizes: number[] = []
    for (let cycle = 0; cycle < 25; cycle++) {
      await service.updateTaskAsync({
        id: task.id,
        actorAgentId: agentId,
        metadata: {
          ...narrativeCycle(cycle),
          evidence: { cycle, checks: ['typecheck', 'build'], notes: 'v'.repeat(200) }
        }
      })
      const row = await service.getTaskDetailAsync(task.id)
      sizes.push(Buffer.byteLength(JSON.stringify(row?.metadata ?? {}), 'utf-8'))
    }

    const last = sizes[sizes.length - 1]
    const mid = sizes[Math.floor(sizes.length / 2)]
    assert.ok(last <= ROW_BUDGET_BYTES, `row metadata must stay under ${ROW_BUDGET_BYTES} B, got ${last} B`)
    // Growth must converge, not track cycle count: once the history pointer's key list is saturated
    // the row size stops moving even though the archived-event count keeps climbing.
    assert.ok(last - mid <= 200, `row metadata must converge, not grow per cycle (cycle 12 ${mid} B, cycle 25 ${last} B)`)

    const persisted = (await service.getTaskDetailAsync(task.id))?.metadata || {}
    for (const key of Object.keys(persisted)) {
      assert.ok(TASK_STATE_KEYS.has(key), `persisted key ${key} is outside the state contract`)
    }

    const history = await service.listTaskMetadataHistoryAsync(task.id, 100)
    assert.ok(history.length >= 25, `every archiving write must leave a history event, got ${history.length}`)
    assert.ok(
      history.some((entry) => Object.keys(entry.fields).includes('reviewCycle7')),
      'archived narrative must remain queryable through task events'
    )
    assert.ok(history.every((entry) => entry.eventType === TASK_METADATA_HISTORY_EVENT))
  })
})

test('legacy oversized records are compacted without losing audit evidence', async () => {
  await withService(async ({ service, wsId, listId, agentId, raw }) => {
    const task = service.createTask({
      listId, title: 'Legacy record with narrative history', status: 'ready',
      metadata: {
        workspaceId: wsId, requiredRoles: ['dev'], assignedAgentId: agentId,
        acceptanceCriteria: ['Keep this'], testPlan: ['Compaction test']
      }
    })

    const legacy: Record<string, unknown> = {
      workspaceId: wsId,
      requiredRoles: ['dev'],
      assignedAgentId: agentId,
      acceptanceCriteria: ['Keep this'],
      routing: { assignedAgentId: agentId }
    }
    for (let cycle = 2; cycle <= 6; cycle++) Object.assign(legacy, narrativeCycle(cycle))
    legacy.implementationEvidence = { branch: 'fix/legacy', notes: 'l'.repeat(2000) }
    legacy.reviewSummary = 'r'.repeat(2000)

    raw.prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?').run(JSON.stringify(legacy), task.id)
    const before = (raw.prepare('SELECT metadata_json as m FROM tasks WHERE id = ?').get(task.id) as { m: string }).m
    assert.ok(Buffer.byteLength(before, 'utf-8') > ROW_BUDGET_BYTES, 'fixture must be an oversized record')

    const outcome = await compactLegacyTaskMetadata(raw, 'sqlite')
    assert.equal(outcome.compactedTasks, 1)

    const after = (raw.prepare('SELECT metadata_json as m FROM tasks WHERE id = ?').get(task.id) as { m: string }).m
    const afterMetadata = JSON.parse(after) as Record<string, unknown>
    assert.ok(Buffer.byteLength(after, 'utf-8') < ROW_BUDGET_BYTES, `compacted row must fit the budget, got ${Buffer.byteLength(after, 'utf-8')} B`)
    assert.deepEqual(afterMetadata.acceptanceCriteria, ['Keep this'])
    assert.equal(afterMetadata.assignedAgentId, agentId)
    assert.equal(afterMetadata.reviewSummary, undefined)

    const history = await service.listTaskMetadataHistoryAsync(task.id, 10)
    const archived = history.find((entry) => entry.eventType === TASK_METADATA_ARCHIVED_EVENT)
    assert.ok(archived, 'compaction must archive the dropped fields as a task event')
    assert.equal(archived?.fields.reviewSummary, legacy.reviewSummary)
    assert.deepEqual(archived?.fields.implementationEvidence, legacy.implementationEvidence)
  })
})

test('compaction is idempotent and leaves contract-clean records untouched', async () => {
  await withService(async ({ service, wsId, listId, agentId, raw }) => {
    service.createTask({
      listId, title: 'Already clean', status: 'ready',
      metadata: {
        workspaceId: wsId, requiredRoles: ['dev'], assignedAgentId: agentId,
        acceptanceCriteria: ['Clean'], testPlan: ['Idempotent compaction']
      }
    })
    const first = await compactLegacyTaskMetadata(raw, 'sqlite')
    assert.equal(first.compactedTasks, 0)
    const second = await compactLegacyTaskMetadata(raw, 'sqlite')
    assert.equal(second.compactedTasks, 0)
  })
})

test('compaction of an oversized record is idempotent: re-run does not duplicate archive events (finding 5a88cdd9)', async () => {
  await withService(async ({ service, wsId, listId, agentId, raw }) => {
    const task = service.createTask({
      listId, title: 'Oversized then re-compacted', status: 'ready',
      metadata: {
        workspaceId: wsId, requiredRoles: ['dev'], assignedAgentId: agentId,
        acceptanceCriteria: ['Keep'], testPlan: ['Re-run compaction']
      }
    })

    // Inject an oversized legacy record directly
    const legacy: Record<string, unknown> = {
      workspaceId: wsId,
      requiredRoles: ['dev'],
      assignedAgentId: agentId,
      acceptanceCriteria: ['Keep'],
      routing: { assignedAgentId: agentId }
    }
    for (let cycle = 1; cycle <= 8; cycle++) Object.assign(legacy, narrativeCycle(cycle))
    legacy.implementationEvidence = { branch: 'fix/rerun', notes: 'n'.repeat(2000) }
    legacy.reviewSummary = 'r'.repeat(2000)
    raw.prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?').run(JSON.stringify(legacy), task.id)

    const before = Buffer.byteLength(
      (raw.prepare('SELECT metadata_json as m FROM tasks WHERE id = ?').get(task.id) as { m: string }).m,
      'utf-8'
    )
    assert.ok(before > ROW_BUDGET_BYTES, `fixture must be oversized, got ${before} B`)

    // First compaction: must compact and archive
    const first = await compactLegacyTaskMetadata(raw, 'sqlite')
    assert.equal(first.compactedTasks, 1, 'first run must compact the oversized record')
    assert.ok(first.archivedKeys > 0, 'first run must archive non-contract keys')

    const eventsAfterFirst = (raw.prepare(
      `SELECT COUNT(*) as count FROM task_events WHERE task_id = ? AND event_type = ?`
    ).get(task.id, TASK_METADATA_ARCHIVED_EVENT) as { count: number }).count
    assert.equal(eventsAfterFirst, 1, 'first run must create exactly one archive event')

    // Second compaction: must be a no-op — the record is now clean
    const second = await compactLegacyTaskMetadata(raw, 'sqlite')
    assert.equal(second.compactedTasks, 0, 're-run on a compacted record must be a no-op')

    const eventsAfterSecond = (raw.prepare(
      `SELECT COUNT(*) as count FROM task_events WHERE task_id = ? AND event_type = ?`
    ).get(task.id, TASK_METADATA_ARCHIVED_EVENT) as { count: number }).count
    assert.equal(eventsAfterSecond, 1, 're-run must not duplicate the archive event')

    // Verify the row is bounded
    const after = Buffer.byteLength(
      (raw.prepare('SELECT metadata_json as m FROM tasks WHERE id = ?').get(task.id) as { m: string }).m,
      'utf-8'
    )
    assert.ok(after < ROW_BUDGET_BYTES, `compacted row must fit the budget, got ${after} B`)
  })
})
