import test from 'node:test'
import assert from 'node:assert/strict'
import { memoryConsistencyChecks, type MemoryConsistencyDeps } from '../src/core/memory-consistency.js'
import type { StorageAdapter } from '../src/db/adapter.js'
import type { AgentsServiceDeps } from '../src/core/agents-service.js'
import type { TaskGraph } from '../src/core/service.js'
import type { WorkspaceRecord } from '../src/core/workspaces.js'

// Injected ports only. A stub SQLite-shaped adapter answers the two module-internal reads
// (fresh-activity agents and open context cycles); no database, process or terminal is touched.
type FreshAgent = { id: string; displayName: string; updatedAt: string }

function harness(overrides: Partial<MemoryConsistencyDeps> = {}, freshAgents: FreshAgent[] = []) {
  const calls: string[] = []
  const adapter = {
    engine: 'sqlite',
    requireSqlite: () => ({ prepare: (sql: string) => ({ all: () => sql.includes('FROM agent_instances') ? freshAgents : [] }) })
  } as unknown as StorageAdapter
  const workspace = { id: 'ws-consistency', title: 'Consistency fixture', metadata: {} } as unknown as WorkspaceRecord
  const port = <T>(name: string, value: T) => async () => { calls.push(name); return value }
  const deps: MemoryConsistencyDeps = {
    getAdapter: () => adapter,
    options: { namespace: 'work' },
    getWorkspaceByIdAsync: async (workspaceId) => { calls.push('getWorkspaceByIdAsync'); return workspaceId === workspace.id ? workspace : null },
    getTaskGraphAsync: async (listId) => { calls.push(`getTaskGraphAsync:${listId}`); return { tasks: [] } as unknown as TaskGraph },
    listAgentInstancesAsync: port('listAgentInstancesAsync', []),
    listActiveAgentInstancesAsync: port('listActiveAgentInstancesAsync', []),
    listReviewFindingsAsync: port('listReviewFindingsAsync', []),
    listLatestQaResultsForTasksAsync: port('listLatestQaResultsForTasksAsync', new Map()),
    listActiveSessionsAsync: port('listActiveSessionsAsync', []),
    listCapabilityMatrixAsync: port('listCapabilityMatrixAsync', []),
    listSummaryWorkflowStatesAsync: port('listSummaryWorkflowStatesAsync', []),
    listSummaryWorkflowRosterSlotsAsync: port('listSummaryWorkflowRosterSlotsAsync', []),
    listTerminalBindings: port('listTerminalBindings', []),
    getRunningPlansCountAsync: port('getRunningPlansCountAsync', 0),
    getRunningExecutionAgentsCountAsync: port('getRunningExecutionAgentsCountAsync', 0),
    findLeadFallback: () => { calls.push('findLeadFallback'); return null },
    findDuplicateMemoryKeysForWorkspaceAsync: port('findDuplicateMemoryKeysForWorkspaceAsync', []),
    findConflictingMemoryClaimsForWorkspaceAsync: port('findConflictingMemoryClaimsForWorkspaceAsync', []),
    getAgentsServiceDeps: () => ({ getAdapter: () => adapter, agentHeartbeatTtlMs: () => 60_000 }) as unknown as AgentsServiceDeps,
    ...overrides
  }
  return { deps, calls, workspace }
}

test('missing workspace returns the empty compat result without reading other ports', async () => {
  const { deps, calls } = harness()
  const result = await memoryConsistencyChecks(deps, 'ws-missing')
  assert.ok(Array.isArray(result))
  assert.equal(result.length, 0)
  assert.equal(result.checks, result, 'the compat result exposes the same array as checks')
  assert.deepEqual(result.rebalanceRecommendations, [])
  assert.deepEqual(calls, ['getWorkspaceByIdAsync'])
})

test('a present workspace reads every injected port once under the namespaced task list', async () => {
  const { deps, calls } = harness()
  const result = await memoryConsistencyChecks(deps, 'ws-consistency')
  assert.equal(result.checks, result)
  assert.ok(Array.isArray(result.rebalanceRecommendations))
  assert.ok(calls.includes('getTaskGraphAsync:work::workspace-ws-consistency'))
  for (const name of ['listAgentInstancesAsync', 'listReviewFindingsAsync', 'findDuplicateMemoryKeysForWorkspaceAsync',
    'findConflictingMemoryClaimsForWorkspaceAsync', 'listSummaryWorkflowRosterSlotsAsync', 'listSummaryWorkflowStatesAsync',
    'listLatestQaResultsForTasksAsync', 'listActiveSessionsAsync', 'listCapabilityMatrixAsync', 'listActiveAgentInstancesAsync',
    'listTerminalBindings', 'findLeadFallback', 'getRunningPlansCountAsync', 'getRunningExecutionAgentsCountAsync']) {
    assert.equal(calls.filter((call) => call === name).length, 1, `${name} is read exactly once`)
  }
})

test('memory-doc ports become duplicate-key and conflicting-claim checks with unchanged text', async () => {
  const { deps } = harness({
    findDuplicateMemoryKeysForWorkspaceAsync: async () => [{ key: 'pref.release', count: 2, paths: ['a.md', 'b.md'] }],
    findConflictingMemoryClaimsForWorkspaceAsync: async () => [{ memoryType: 'decision', topic: 'release', paths: ['c.md', 'd.md'] }]
  })
  const result = await memoryConsistencyChecks(deps, 'ws-consistency')
  assert.deepEqual(result.filter((check) => check.kind === 'duplicate_memory_key'), [{
    id: 'memory-key-pref.release',
    severity: 'medium',
    kind: 'duplicate_memory_key',
    title: 'Multiple active memory docs share the same key',
    detail: 'Memory key "pref.release" has 2 active docs (a.md, b.md). This weakens durable recall until older entries are superseded or archived.'
  }])
  assert.deepEqual(result.filter((check) => check.kind === 'conflicting_memory_claims'), [{
    id: 'memory-claim-decision-release',
    severity: 'medium',
    kind: 'conflicting_memory_claims',
    title: 'Conflicting memory claims detected for the same topic',
    detail: 'Active decision memories for topic "release" appear to disagree (c.md, d.md). Review and supersede stale claims.'
  }])
})

test('a fresh active agent missing from the roster is reported as a visibility mismatch', async () => {
  const { deps } = harness({}, [{ id: 'agent-fresh', displayName: 'cl-fixture-alpha', updatedAt: '2026-10-20T00:00:00.000Z' }])
  const result = await memoryConsistencyChecks(deps, 'ws-consistency')
  const mismatch = result.filter((check) => check.kind === 'agent_roster_visibility_mismatch')
  assert.equal(mismatch.length, 1)
  assert.equal(mismatch[0].id, 'agent-roster-visibility-agent-fresh')
  assert.equal(mismatch[0].severity, 'high')
})

test('a failing terminal-binding port stays non-fatal and keeps the other checks', async () => {
  const { deps } = harness({
    listTerminalBindings: async () => { throw new Error('binding read failed') },
    findDuplicateMemoryKeysForWorkspaceAsync: async () => [{ key: 'pref.release', count: 2, paths: ['a.md', 'b.md'] }]
  })
  const result = await memoryConsistencyChecks(deps, 'ws-consistency')
  assert.equal(result.filter((check) => check.kind === 'duplicate_memory_key').length, 1)
  assert.equal(result.some((check) => check.kind === 'agent_terminal_binding_missing' || check.kind === 'context_overflow_risk'), false)
})
