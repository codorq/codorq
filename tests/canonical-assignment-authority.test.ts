import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { canonicalizeTaskAssignmentMetadata } from '../src/core/task-stage-routing.js'
import { describeAssignmentRefusal, readRoutingAssignmentRejection } from '../src/core/assignment-refusal.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'

// Two authoritative assignment fields, with precedence decided by call order and status class,
// produced both the precedence surprises and the false refusal explanation that went with them.
// metadata.assignedAgentId is now the only mutable authority and routing.assignedAgentId is a
// derived copy (task 0e0916d4, defects A and I).

const semanticDisabled: SemanticRuntimeConfig = {
  enabled: false, provider: 'local-hash', model: 'local-hash-v1', dims: 384,
  minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000
}

async function newService(wsId: string) {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false, namespace: 'work', policy: 'default', sensitivity: 'private',
    semantic: semanticDisabled, schedulerDisabled: true, agentHeartbeatTtlMs: 60_000
  })
  service.upsertWorkspace({ id: wsId, title: 'Canonical assignment', paths: [`/tmp/${wsId}`] })
  return { db, service, listId: `work::workspace-${wsId}` }
}

function registerAgent(db: any, wsId: string, id: string, roles: string[]) {
  const now = new Date().toISOString()
  db.raw().prepare(`
    INSERT INTO agent_instances (id, workspace_id, family, display_name, role_json, status, registered_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, wsId, 'claude', id, JSON.stringify(roles), 'active', now, now)
}

const routingOf = (task: any) => (task.metadata?.routing || {}) as Record<string, unknown>
const readStringLike = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value : undefined)

test('a stale routing value never decides the owner: the top-level write wins on every status', async () => {
  for (const status of ['ready', 'blocked', 'ready_for_review', 'ready_for_qa'] as const) {
    const wsId = `ws-canon-${status}`
    const { db, service, listId } = await newService(wsId)
    try {
      registerAgent(db, wsId, 'agent-old', ['dev', 'reviewer', 'qa'])
      registerAgent(db, wsId, 'agent-new', ['dev', 'reviewer', 'qa'])
      const task = service.createTask({
        listId, title: `Owner on ${status}`, status: 'ready', actorAgent: 'human',
        metadata: {
          workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'],
          assignedAgentId: 'agent-old', routing: { assignedAgentId: 'agent-old' }
        }
      })
      // New tasks may only start draft or ready, and walking the whole transition path would test
      // the status machine rather than assignment authority, so the fixture is placed directly.
      db.raw().prepare('UPDATE tasks SET status = ? WHERE id = ?').run(status, task.id)
      // The shape the defect described: routing still names the previous owner while the caller
      // writes a new one at the top level. Status is untouched so this isolates assignment
      // authority from the stage transition rules.
      const updated = service.updateTask({
        id: task.id, actorAgent: 'claude', actorAgentId: 'agent-old',
        metadata: { assignedAgentId: 'agent-new', routing: { assignedAgentId: 'agent-old' } }
      })
      assert.equal(updated.metadata?.assignedAgentId, 'agent-new', `${status}: top level is authoritative`)
      assert.equal(routingOf(updated).assignedAgentId, 'agent-new', `${status}: routing follows as a derived copy`)
    } finally {
      await db.close()
    }
  }
})

test('a legacy routing-only record keeps its assignment, deterministically and visibly', async () => {
  const wsId = 'ws-canon-legacy'
  const { db, service, listId } = await newService(wsId)
  try {
    registerAgent(db, wsId, 'agent-legacy', ['dev'])
    const task = service.createTask({
      listId, title: 'Legacy routing-only', status: 'ready', actorAgent: 'human',
      metadata: {
        workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'],
        routing: { assignedAgentId: 'agent-legacy' }
      }
    })
    // Promotion, not reassignment: there is no competing top-level value, and the record says so.
    assert.equal(task.metadata?.assignedAgentId, 'agent-legacy')
    const adopted = routingOf(task).assignmentAdoptedFromRouting as Record<string, unknown> | undefined
    assert.equal(adopted?.agentId, 'agent-legacy', 'the promotion is stamped rather than silent')
    assert.ok(typeof adopted?.at === 'string' && adopted.at.length > 0)

    // A later unrelated write does not re-derive or re-pin anything.
    const touched = service.updateTask({ id: task.id, description: 'unrelated', actorAgent: 'human' })
    assert.equal(touched.metadata?.assignedAgentId, 'agent-legacy')
  } finally {
    await db.close()
  }
})

test('a conflicted target is still refused, and the refusal is recorded where the receipt can read it', async () => {
  const wsId = 'ws-canon-sod'
  const { db, service, listId } = await newService(wsId)
  try {
    registerAgent(db, wsId, 'impl-1', ['dev', 'reviewer'])
    registerAgent(db, wsId, 'rev-1', ['dev', 'reviewer'])
    const task = service.createTask({
      listId, title: 'Conflicted reviewer', status: 'ready', actorAgent: 'human',
      metadata: {
        workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'],
        lastImplementerAgentId: 'impl-1'
      }
    })
    db.raw().prepare('UPDATE tasks SET status = ? WHERE id = ?').run('ready_for_review', task.id)

    // Asking for the implementer as their own reviewer must stay refused. Making the top-level
    // field authoritative does not soften the guard; it only changes who decides among clean targets.
    const refused = service.updateTask({
      id: task.id, actorAgent: 'claude', actorAgentId: 'impl-1',
      metadata: { assignedAgentId: 'impl-1' }
    })
    assert.notEqual(refused.metadata?.assignedAgentId, 'impl-1', 'separation of duties still refuses the implementer')
    const rejection = readRoutingAssignmentRejection(refused.metadata)
    assert.equal(rejection?.agentId, 'impl-1')
    assert.equal(rejection?.reason, 'sod_violation')
    assert.equal(rejection?.stage, 'ready_for_review')

    // And the receipt the caller sees is built from that record rather than from a fixed guess.
    const message = describeAssignmentRefusal({
      requestedAgentId: 'impl-1',
      resultingAgentId: readStringLike(refused.metadata?.assignedAgentId),
      status: 'ready_for_review',
      rejection,
      actorIsLead: false
    })
    assert.match(message, /Separation of duties rejected that agent at the ready_for_review stage/)

    // A clean target on the same stage is accepted, so the refusal above is specific, not blanket.
    const accepted = service.updateTask({
      id: task.id, actorAgent: 'claude', actorAgentId: 'impl-1',
      metadata: { assignedAgentId: 'rev-1' }
    })
    assert.equal(accepted.metadata?.assignedAgentId, 'rev-1')
    assert.equal(routingOf(accepted).assignedAgentId, 'rev-1')
    assert.equal(readRoutingAssignmentRejection(accepted.metadata), undefined, 'a clean assignment clears the stale rejection')
  } finally {
    await db.close()
  }
})

test('an explicit unassign clears both fields and leaves no derived remnant', async () => {
  const wsId = 'ws-canon-clear'
  const { db, service, listId } = await newService(wsId)
  try {
    registerAgent(db, wsId, 'agent-a', ['dev'])
    const task = service.createTask({
      listId, title: 'Release me', status: 'ready', actorAgent: 'human',
      metadata: {
        workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'],
        assignedAgentId: 'agent-a', routing: { assignedAgentId: 'agent-a' }
      }
    })
    const cleared = service.updateTask({ id: task.id, actorAgent: 'human', metadata: { assignedAgentId: null } })
    assert.equal(cleared.metadata?.assignedAgentId, undefined)
    assert.equal(routingOf(cleared).assignedAgentId, undefined)
  } finally {
    await db.close()
  }
})

test('canonicalization is a pure derivation of the top-level field', () => {
  // Routing drifted: the derived copy is corrected, the authority is not.
  const drifted = canonicalizeTaskAssignmentMetadata({
    assignedAgentId: 'top', assignedDisplayName: 'Top', routing: { assignedAgentId: 'stale', assignedDisplayName: 'Stale' }
  })
  assert.equal(drifted?.assignedAgentId, 'top')
  assert.equal((drifted?.routing as any).assignedAgentId, 'top')
  assert.equal((drifted?.routing as any).assignedDisplayName, 'Top')

  // reviewRouting is a legacy envelope and must not outrank the top-level field either.
  const reviewEnvelope = canonicalizeTaskAssignmentMetadata({
    assignedAgentId: 'top', reviewRouting: { assignedAgentId: 'reviewer-pin' }
  })
  assert.equal(reviewEnvelope?.assignedAgentId, 'top')

  // Only when nothing is assigned at the top level does a legacy value get promoted.
  const promoted = canonicalizeTaskAssignmentMetadata({ routing: { assignedAgentId: 'legacy' } })
  assert.equal(promoted?.assignedAgentId, 'legacy')
  assert.ok((promoted?.routing as any).assignmentAdoptedFromRouting)

  // An explicit clear beats everything, including a routing value in the same write.
  const cleared = canonicalizeTaskAssignmentMetadata(
    { assignedAgentId: 'top', routing: { assignedAgentId: 'top' } },
    { assignedAgentId: null }
  )
  assert.equal(cleared?.assignedAgentId, undefined)
  assert.equal((cleared?.routing as any).assignedAgentId, undefined)
})

test('a separation-of-duties refusal reports its real reason and a remedy the caller can use', () => {
  const rejection = { agentId: 'impl-1', reason: 'sod_violation', stage: 'ready_for_review', at: '2026-09-06T10:00:00.000Z' }

  const forWorker = describeAssignmentRefusal({
    requestedAgentId: 'impl-1', resultingAgentId: 'rev-1', status: 'ready_for_review', rejection, actorIsLead: false
  })
  assert.match(forWorker, /Separation of duties rejected that agent at the ready_for_review stage/)
  assert.match(forWorker, /2026-09-06T10:00:00\.000Z/)
  assert.match(forWorker, /routing\.assignmentRejected/)
  // The old text named assignmentRecovery for every cause, including the one it cannot fix.
  assert.doesNotMatch(forWorker, /use assignmentRecovery/)
  assert.match(forWorker, /verified operator or active workspace lead/)
  assert.match(forWorker, /routing\.sodException/)
  assert.doesNotMatch(forWorker, /not overridable/)

  // Routine lead assignment still refuses; a separate verified task-stage exception is required.
  const forLead = describeAssignmentRefusal({
    requestedAgentId: 'impl-1', resultingAgentId: 'rev-1', status: 'ready_for_review', rejection, actorIsLead: true
  })
  assert.match(forLead, /does not bypass it/)

  // No routing pin is blamed when none was the cause.
  const noRejection = describeAssignmentRefusal({
    requestedAgentId: 'other', resultingAgentId: 'rev-1', status: 'in_progress', actorIsLead: true
  })
  assert.doesNotMatch(noRejection, /routing\.assignedAgentId/)
  assert.match(noRejection, /assignmentRecovery/, 'a lead on a recoverable status is offered the remedy that works')

  const nonLead = describeAssignmentRefusal({
    requestedAgentId: 'other', resultingAgentId: 'rev-1', status: 'in_progress', actorIsLead: false
  })
  assert.match(nonLead, /requires a lead actor/)

  // ready_* queue states carry no claim, so recovery is never the remedy there.
  const queueState = describeAssignmentRefusal({
    requestedAgentId: 'other', status: 'ready_for_qa', actorIsLead: true
  })
  assert.doesNotMatch(queueState, /assignmentRecovery/)
})

test('the rejection reader tolerates every shape a record can be in', () => {
  assert.equal(readRoutingAssignmentRejection(undefined), undefined)
  assert.equal(readRoutingAssignmentRejection({}), undefined)
  assert.equal(readRoutingAssignmentRejection({ routing: 'nonsense' }), undefined)
  assert.equal(readRoutingAssignmentRejection({ routing: { assignmentRejected: [] } }), undefined)
  assert.deepEqual(
    readRoutingAssignmentRejection({ routing: { assignmentRejected: { agentId: 'a', reason: 'sod_violation', stage: 'ready_for_qa', at: 'now' } } }),
    { agentId: 'a', reason: 'sod_violation', stage: 'ready_for_qa', at: 'now' }
  )
})
