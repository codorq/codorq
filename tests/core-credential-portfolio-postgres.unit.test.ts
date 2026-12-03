import assert from 'node:assert/strict'
import test from 'node:test'
import { decodeCredentialPortfolioPacket, type CredentialPortfolioPacket } from '../src/core/credentials/portfolio-postgres.js'

const scope = { listId: 'work::workspace-example', workspaceId: 'example', namespace: 'work' }
function packet(): CredentialPortfolioPacket {
  return { targetCount: 1, taskCount: 2, edgeCount: 1, rosterCount: 0,
    tasks: ['a', 'b'].map(id => ({ id, listId: scope.listId, title: id, status: 'ready', priority: 2,
      updatedAt: '2026-10-18T00:00:00Z', metadataPresent: false, scopeValid: true })),
    edges: [{ taskId: 'a', parentId: 'b', depType: 'blocks', status: 'ready', scopeValid: true }], roster: [] }
}

test('portfolio snapshot decoder preserves absent versus present-empty metadata', () => {
  const input = packet()
  input.tasks[1].metadataPresent = true
  input.tasks[1].metadata = {}
  const { rows } = decodeCredentialPortfolioPacket(input, scope, 1000, 500)
  assert.equal(rows[0].metadata, undefined)
  assert.deepEqual(rows[1].metadata, {})
})

test('portfolio dependency counts use canonical blocks and verified source integration', () => {
  const input = packet()
  assert.equal(decodeCredentialPortfolioPacket(input, scope, 1000, 500).rows[0].unsatisfiedDependencyCount, 1)
  input.edges[0].status = 'done'
  assert.equal(decodeCredentialPortfolioPacket(input, scope, 1000, 500).rows[0].unsatisfiedDependencyCount, 0)
  input.edges[0] = { ...input.edges[0], status: 'tested', depType: 'source_integrated',
    metadata: { acceptedCandidate: { commit: 'exact' }, sourceIntegration: { candidateCommit: 'exact', verifiedAt: 'now' } } }
  assert.equal(decodeCredentialPortfolioPacket(input, scope, 1000, 500).rows[0].unsatisfiedDependencyCount, 0)
  input.edges[0].metadata = { acceptedCandidate: { commit: 'other' }, sourceIntegration: { candidateCommit: 'exact', verifiedAt: 'now' } }
  assert.equal(decodeCredentialPortfolioPacket(input, scope, 1000, 500).rows[0].unsatisfiedDependencyCount, 1)
})

test('portfolio snapshot refuses scope/count/byte overflow and uses binding-only for missing PID observations', () => {
  const invalid = packet(); invalid.edges[0].scopeValid = false
  assert.throws(() => decodeCredentialPortfolioPacket(invalid, scope, 1000, 500))
  const count = packet(); count.taskCount++
  assert.throws(() => decodeCredentialPortfolioPacket(count, scope, 1000, 500))
  const bytes = packet(); bytes.tasks[0].title = 'x'.repeat(1024 * 1024)
  assert.throws(() => decodeCredentialPortfolioPacket(bytes, scope, 1000, 500))
  const pid = packet(); pid.rosterCount = 1
  pid.roster = [{ id: 'agent', status: 'active', scopeValid: true, sessionPid: 42,
    sessionUpdatedAt: null, hasLiveTerminalBinding: true }]
  assert.equal(decodeCredentialPortfolioPacket(pid, scope, 1000, 500).roster[0].isLive, true)
})

// Prepared for the dedicated budget; no test execution admitted yet.
test('dedicated portfolio budget accommodates a complete 300-row presentation fixture', () => {
  const input = packet()
  input.tasks = Array.from({ length: 300 }, (_, index) => ({ ...input.tasks[0], id: `task-${index}`, metadataPresent: true,
    metadata: { parentSummaryTaskId: null, summaryTaskId: null, parentTaskId: null, isSummaryTask: null,
      assignedAgentId: null, delivery: false, backlogDecision: null, portfolio: null, staleAssignmentEscalation: null } }))
  input.taskCount = 300; input.edges = []; input.edgeCount = 0
  const bytes = Buffer.byteLength(JSON.stringify(input))
  assert.ok(bytes <= 1024 * 1024)
  assert.ok(6 * bytes <= 6 * 1024 * 1024)
  assert.equal(decodeCredentialPortfolioPacket(input, scope, 1000, 500).rows.length, 300)
})

test('portfolio decoder normalizes invalid status and retains no-PID TTL/binding semantics', () => {
  const invalid = packet(); invalid.tasks[0].status = 'unknown' as never
  assert.throws(() => decodeCredentialPortfolioPacket(invalid, scope, 1000, 500), { name: 'CoreAuthError', message: 'policy_denied' })
  const input = packet(); input.rosterCount = 3
  input.roster = [
    { id: 'fresh', status: 'active', scopeValid: true, sessionPid: null, sessionUpdatedAt: '1970-01-01T00:00:00.501Z', hasLiveTerminalBinding: false },
    { id: 'boundary', status: 'active', scopeValid: true, sessionPid: null, sessionUpdatedAt: '1970-01-01T00:00:00.500Z', hasLiveTerminalBinding: false },
    { id: 'binding', status: 'active', scopeValid: true, sessionPid: null, sessionUpdatedAt: null, hasLiveTerminalBinding: true }
  ]
  assert.deepEqual(decodeCredentialPortfolioPacket(input, scope, 1000, 500).roster.map(row => row.isLive), [true, false, true])
})

test('positive PID portfolio reads observation or binding and ignores heartbeat', () => {
  const input = packet(); input.rosterCount = 1
  const target = { agentId: 'agent', sessionId: 's', pid: 42, workspaceId: scope.workspaceId, namespace: scope.namespace }
  input.roster = [{ id: 'agent', status: 'active', scopeValid: true, sessionPid: 42, sessionId: 's',
    sessionUpdatedAt: new Date(200000).toISOString(), hasLiveTerminalBinding: false }]
  const live = () => decodeCredentialPortfolioPacket(input, scope, 200000, 500).roster[0].isLive
  assert.equal(live(), false)
  input.roster[0].observation = { ...target, result: 'alive', observedAt: 200000 }
  assert.equal(live(), true)
  for (const observedAt of [200001, 20000]) {
    input.roster[0].observation.observedAt = observedAt
    assert.equal(live(), false)
  }
  input.roster[0].hasLiveTerminalBinding = true
  assert.equal(live(), true)
})
