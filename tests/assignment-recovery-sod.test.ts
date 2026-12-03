import test from 'node:test'
import assert from 'node:assert/strict'
import {
  recoverTasksFromStaleAssignmentsPostgres,
  recoverTasksFromStaleAssignmentsSqlite,
  selectDeterministicAssignmentRecoveryTarget,
  type AssignmentRecoveryStoreDeps,
  type AssignmentRecoveryTarget
} from '../src/core/assignment-recovery-store.js'
import type { AgentRole } from '../src/agents.js'

const STALE_QA = { id: 'claude-qa-stale', workspaceId: 'ws-sod', family: 'claude' }

function agent(id: string, roles: AgentRole[]): AssignmentRecoveryTarget {
  return { id, family: 'claude', roles, isLead: false, metadata: {} }
}

function qaStageMetadata(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    assignedAgentId: STALE_QA.id,
    requiredRoles: ['qa'],
    lastImplementerAgentId: 'claude-impl',
    lastReviewerAgentId: 'claude-reviewer',
    routing: { assignedAgentId: 'claude-reviewer' },
    ...overrides
  }
}

test('recovery target selection skips the reviewer of a ready_for_qa task', () => {
  const selection = selectDeterministicAssignmentRecoveryTarget(
    [agent('claude-reviewer', ['reviewer', 'qa']), agent('claude-qa2', ['qa'])],
    STALE_QA,
    qaStageMetadata(),
    ['qa'],
    STALE_QA.id,
    'ready_for_qa'
  )

  assert.equal(selection.target, null)
  assert.deepEqual(selection.sodExcludedAgentIds, ['claude-reviewer'])
})

test('recovery target selection falls through to an SoD-eligible candidate', () => {
  const selection = selectDeterministicAssignmentRecoveryTarget(
    [agent('claude-reviewer', ['reviewer', 'qa']), agent('claude-qa2', ['qa'])],
    STALE_QA,
    qaStageMetadata({ assignmentRecoveredFrom: 'claude-qa2' }),
    ['qa'],
    STALE_QA.id,
    'ready_for_qa'
  )

  assert.equal(selection.target?.id, 'claude-qa2')
  assert.deepEqual(selection.sodExcludedAgentIds, ['claude-reviewer'])
})

test('recovery target selection rejects an explicit rotation onto the implementer', () => {
  const selection = selectDeterministicAssignmentRecoveryTarget(
    [agent('claude-impl', ['qa'])],
    STALE_QA,
    qaStageMetadata(),
    ['qa'],
    STALE_QA.id,
    'ready_for_qa',
    [],
    'claude-impl'
  )

  assert.equal(selection.target, null)
  assert.deepEqual(selection.sodExcludedAgentIds, ['claude-impl'])
})

test('recovery target selection honours a sanctioned SoD override', () => {
  const selection = selectDeterministicAssignmentRecoveryTarget(
    [agent('claude-reviewer', ['reviewer', 'qa'])],
    STALE_QA,
    qaStageMetadata({ sodOverride: { allowed: true, reason: 'single-agent workspace' } }),
    ['qa'],
    STALE_QA.id,
    'ready_for_qa'
  )

  assert.equal(selection.target?.id, 'claude-reviewer')
  assert.deepEqual(selection.sodExcludedAgentIds, [])
})

// The QA agent of an earlier failed round is named nowhere in metadata — only
// the transition history records it — so it is the case metadata alone misses.
const OLD_QA = 'claude-qa-old'

function twoRoundQaMetadata(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return qaStageMetadata({
    lastQaAgentId: 'claude-qa-recent',
    routing: { assignedAgentId: OLD_QA },
    ...overrides
  })
}

const TWO_ROUND_QA_HISTORY = [
  { to: 'qa_failed', actorAgentId: OLD_QA, actorFamily: 'claude' },
  { to: 'ready_for_review', actorAgentId: 'claude-impl', actorFamily: 'claude' },
  { to: 'ready_for_qa', actorAgentId: 'claude-reviewer', actorFamily: 'claude' },
  { to: 'qa_failed', actorAgentId: 'claude-qa-recent', actorFamily: 'claude' }
]

const TWO_ROUND_QA_EVENT_ROWS = TWO_ROUND_QA_HISTORY.map((entry) => ({
  actorAgent: entry.actorFamily,
  actorAgentId: entry.actorAgentId,
  payloadJson: JSON.stringify({ status: { from: 'qa_in_progress', to: entry.to } })
}))

// No lastQaAgentId here: the stage-routing normalizer re-pins it as the preferred
// re-QA agent, which would mask the assignment the recovery path itself makes.
const SOD_BLOCKED_TASK_ROW = {
  id: 'task-1',
  title: 'SoD-blocked QA task',
  status: 'ready_for_qa',
  updatedAt: '2026-08-01T00:00:00.000Z',
  rowVersion: '42',
  metadataJson: JSON.stringify(qaStageMetadata({ routing: { assignedAgentId: OLD_QA } }))
}

test('sqlite recovery emits no success effects when the snapshot loses', () => {
  let events = 0
  let messages = 0
  const deps: AssignmentRecoveryStoreDeps = {
    db: { prepare(sql: string) {
      if (sql.includes('UPDATE tasks')) return { run: () => ({ changes: 0 }) }
      if (sql.includes('FROM task_events')) return { all: () => TWO_ROUND_QA_EVENT_ROWS }
      return { all: () => [SOD_BLOCKED_TASK_ROW] }
    } }, namespace: 'work', listActiveAgentInstances: () => [agent(OLD_QA, ['qa'])] as never,
    insertTaskEvent: () => { events += 1 }, postChannelMessage: async () => { messages += 1 }
  }
  assert.equal(recoverTasksFromStaleAssignmentsSqlite(deps, 'ws-sod', [STALE_QA], '2026-08-01T00:00:00.000Z'), 0)
  assert.equal(events, 0)
  assert.equal(messages, 0)
})

test('postgres recovery emits no success effects when the original xmin loses', async () => {
  let effects = 0
  const pool = { query: async (sql: string, params?: unknown[]) => {
    if (sql.includes('UPDATE tasks')) {
      assert.match(sql, /xmin = \$9::xid/)
      assert.equal(params?.[8], '42')
      return { rows: [], rowCount: 0 }
    }
    if (sql.includes('INSERT INTO task_events')) { effects += 1; return { rows: [] } }
    if (sql.includes('FROM agent_instances')) return { rows: [{ id: OLD_QA, family: 'claude', roleJson: JSON.stringify(['qa']), isLead: false, metadataJson: null }] }
    if (sql.includes('FROM task_events')) return { rows: TWO_ROUND_QA_EVENT_ROWS }
    if (sql.includes('FROM tasks')) return { rows: [SOD_BLOCKED_TASK_ROW] }
    return { rows: [] }
  } } as unknown as import('pg').Pool
  const deps: AssignmentRecoveryStoreDeps = {
    db: undefined, namespace: 'work', listActiveAgentInstances: () => [], insertTaskEvent: () => { effects += 1 },
    postChannelMessage: async () => { effects += 1 }
  }
  assert.equal(await recoverTasksFromStaleAssignmentsPostgres(deps, 'ws-sod', [STALE_QA], '2026-08-01T00:00:00.000Z', pool), 0)
  assert.equal(effects, 0)
})

test('recovery target selection skips a QA agent that failed an earlier round', () => {
  const selection = selectDeterministicAssignmentRecoveryTarget(
    [agent(OLD_QA, ['qa']), agent('claude-qa-fresh', ['qa'])],
    STALE_QA,
    twoRoundQaMetadata({ assignmentRecoveredFrom: 'claude-qa-fresh' }),
    ['qa'],
    STALE_QA.id,
    'ready_for_qa',
    TWO_ROUND_QA_HISTORY
  )

  assert.equal(selection.target?.id, 'claude-qa-fresh')
  assert.deepEqual(selection.sodExcludedAgentIds, [OLD_QA])
})

function assertSodBlockedRecovery(
  updates: unknown[][],
  events: Array<{ payload?: Record<string, unknown> }>,
  channelMessages: Array<{ topic: string; message: string; metadata?: Record<string, unknown> }>
): void {
  const [status, metadataJson] = updates[0] as [string, string]
  assert.equal(status, 'ready_for_qa')
  const metadata = JSON.parse(metadataJson)
  assert.equal(metadata.assignedAgentId, undefined)
  assert.equal(metadata.assignmentRecoveredTo, undefined)
  assert.deepEqual(metadata.assignmentRecoverySodBlocked.excludedAgentIds, [OLD_QA])

  const recoveryEvent = events.find((entry) => (entry.payload as any)?.assignmentRecovery)
  assert.deepEqual((recoveryEvent?.payload as any).assignmentRecovery.sodExcludedAgentIds, [OLD_QA])

  assert.equal(channelMessages.length, 1)
  assert.equal(channelMessages[0].topic, 'workspace/ws-sod/lead')
  assert.equal(channelMessages[0].metadata?.event, 'assignment_recovery_sod_blocked')
  assert.match(channelMessages[0].message, /separation-of-duties ineligible/)
}

test('sqlite recovery leaves an SoD-blocked task unassigned and raises lead attention', () => {
  const updates: unknown[][] = []
  const events: Array<{ payload?: Record<string, unknown> }> = []
  const channelMessages: Array<{ topic: string; message: string; metadata?: Record<string, unknown> }> = []

  const deps: AssignmentRecoveryStoreDeps = {
    db: {
      prepare(sql: string) {
        // The recovery write carries a live-assignee guard, so its own text contains SELECT;
        // it has to be recognised before the read branches.
        if (sql.includes('UPDATE tasks')) {
          return { run: (...args: unknown[]) => { updates.push(args); return { changes: 1 } } }
        }
        if (sql.includes('FROM task_events')) return { all: () => TWO_ROUND_QA_EVENT_ROWS }
        return { all: () => [SOD_BLOCKED_TASK_ROW] }
      }
    },
    namespace: 'work',
    listActiveAgentInstances: () => [agent(OLD_QA, ['qa'])] as never,
    insertTaskEvent: (_listId, _taskId, _eventType, _actorAgent, payload) => {
      events.push({ payload })
    },
    postChannelMessage: async (input) => {
      channelMessages.push({ topic: input.topic, message: input.message, metadata: input.metadata })
    }
  }

  const recovered = recoverTasksFromStaleAssignmentsSqlite(deps, 'ws-sod', [STALE_QA], '2026-08-01T00:00:00.000Z')

  assert.equal(recovered, 1)
  assertSodBlockedRecovery(updates, events, channelMessages)
})

test('postgres recovery matches the sqlite SoD-blocked outcome', async () => {
  const updates: unknown[][] = []
  const events: Array<{ payload?: Record<string, unknown> }> = []
  const channelMessages: Array<{ topic: string; message: string; metadata?: Record<string, unknown> }> = []

  const pool = {
    async query(sql: string, params?: unknown[]) {
      // Checked first: the guarded recovery write also selects from agent_instances.
      if (sql.includes('UPDATE tasks')) {
        updates.push(params || [])
        return { rows: [], rowCount: 1 }
      }
      if (sql.includes('FROM agent_instances')) {
        return { rows: [{ id: OLD_QA, family: 'claude', roleJson: JSON.stringify(['qa']), isLead: false, metadataJson: null }] }
      }
      if (sql.includes('FROM task_events')) return { rows: TWO_ROUND_QA_EVENT_ROWS }
      if (sql.includes('FROM tasks')) return { rows: [SOD_BLOCKED_TASK_ROW] }
      if (sql.includes('INSERT INTO task_events')) {
        events.push({ payload: JSON.parse(String((params || [])[5])) })
        return { rows: [] }
      }
      return { rows: [] }
    }
  } as unknown as import('pg').Pool

  const deps: AssignmentRecoveryStoreDeps = {
    db: undefined,
    namespace: 'work',
    listActiveAgentInstances: () => [],
    insertTaskEvent: () => undefined,
    postChannelMessage: async (input) => {
      channelMessages.push({ topic: input.topic, message: input.message, metadata: input.metadata })
    }
  }

  const recovered = await recoverTasksFromStaleAssignmentsPostgres(
    deps,
    'ws-sod',
    [STALE_QA],
    '2026-08-01T00:00:00.000Z',
    pool
  )

  assert.equal(recovered, 1)
  assertSodBlockedRecovery(updates, events, channelMessages)
})
