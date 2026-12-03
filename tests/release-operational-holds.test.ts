import test from 'node:test'
import assert from 'node:assert/strict'
import { operationalHolds } from '../web/src/cockpit/operational-holds.js'
import { projectReleaseReport } from '../web/src/cockpit/release-report-model.js'
import type { ScopeData } from '../web/src/cockpit/report-scope-data.js'
import { readWorkspaceFamilyPause } from '../src/core/scheduler-assignment.js'
import type { OperatorHoldRecord } from '../src/core/operator-holds.js'
const now = Date.parse('2026-10-11T10:00:00Z')
const hold = (id: string, overrides: Partial<OperatorHoldRecord> = {}): OperatorHoldRecord => ({ id, scope: 'runtime', scopeId: null, families: null, state: 'paused', actor: 'operator', createdAt: '', updatedAt: '', ...overrides })
const scope = (id = 'a') => ({ namespace: 'work', bootstrap: { workspace: { id, title: id, status: 'active', operatorHolds: [] }, agents: [{ id: 'agent', displayName: 'Current Alpha' }] }, graph: { graph: { tasks: [] } }, families: { workspaceId: id, families: [] }, attention: { signals: [] } }) as unknown as ScopeData

test('runtime/group/workspace holds retain actual scope, filter ended/expired records and isolate member workspaces', () => {
  const a = scope(), b = scope('b')
  const workspace = a.bootstrap.workspace as typeof a.bootstrap.workspace & { operatorHolds: OperatorHoldRecord[] }
  workspace.operatorHolds = [hold('runtime'), hold('group', { scope: 'group', scopeId: 'current-group', families: ['claude'], state: 'draining' }), hold('workspace', { scope: 'workspace', scopeId: 'a' }), hold('wrong-workspace', { scope: 'workspace', scopeId: 'b' }), hold('expired', { expiresAt: '2026-10-11T09:00:00Z' }), hold('ended', { endedAt: '2026-10-11T09:00:00Z' })]
  ;(b.bootstrap.workspace as typeof workspace).operatorHolds = [hold('outside', { scope: 'workspace', scopeId: 'b' })]
  const model = projectReleaseReport([], { namespace: 'work', workspaceIds: new Set(['a']), operationalScopes: [a, b], nowMs: now })
  assert.deepEqual(model.operationalHolds.map(row => row.id), ['runtime', 'group', 'workspace'])
  assert.match(model.operationalHolds[1].title, /Group hold.*claude families only/)
  assert.match(model.operationalHolds[1].next, /Lead to finish owned work/)
})

test('family policy honours global inheritance and enforced expiry without inventing expiry for until notes', () => {
  const a = scope()
  a.families.families = [
    { family: 'claude', configured: 'inherit', effective: 'disabled', source: 'global' },
    { family: 'codex', configured: 'disabled', effective: 'disabled', source: 'workspace', until: '2026-10-11T09:00:00Z', untilEnforced: false },
    { family: 'antigravity', configured: 'disabled', effective: 'disabled', source: 'workspace', until: '2026-10-11T09:00:00Z', untilEnforced: true }
  ]
  const rows = operationalHolds([a], null, now).operational
  assert.equal(rows.length, 2)
  assert.match(rows[0].title, /global policy/)
  assert.match(rows[1].next, /stored until note does not lift it automatically/)
  a.bootstrap.workspace.metadata = { familyPauses: { private: { paused: true, until: '2020-01-01' } }, oldCheckpoint: 'PAUSED.md' }
  assert.match(operationalHolds([a], null, now).operational.find(row => row.id === 'family:a:private')?.next || '', /stored until note/)
})

test('agent identity/capacity holds are separate, scoped to release assignments, and drive the affected task next step', () => {
  const a = scope()
  a.graph.graph.tasks = [{ id: 'in-release', listId: 'work::workspace-a', title: 'Current work', status: 'in_progress', priority: 1, complexity: 1, isReady: false, dependsOn: [], blockedBy: [], createdAt: '', updatedAt: '', metadata: { assignedAgentId: 'agent' } }]
  const signal = { id: 'dead', category: 'transport_dead' as const, severity: 'high' as const, workspaceId: 'a', subject: { kind: 'agent' as const, id: 'agent', label: 'Old name' }, taskId: 'in-release', reason: '', detectedAt: '', requiresOperator: false, leadActionable: true }
  assert(a.attention)
  a.attention.signals = [signal, { ...signal, id: 'other-release', taskId: 'outside' }, { ...signal, id: 'other-workspace', workspaceId: 'b' }, { ...signal, id: 'expired-capacity', category: 'provider_capacity', capacity: { provider: 'private', family: 'codex', scope: 'agent', kind: 'retry', nextRetryAt: '2026-10-11T09:00:00Z', clearRequired: false, subjectPresent: true } }]
  const model = projectReleaseReport(a.graph.graph.tasks, { namespace: 'work', operationalScopes: [a], taskIds: new Set(['in-release']), nowMs: now })
  assert.equal(model.operationalHolds.length, 0)
  assert.equal(model.agentHolds.length, 1)
  assert.match(model.agentHolds[0].title, /Current Alpha/)
  assert.match(model.lanes[0].rows[0].next, /Lead to recover or reroute/)
})

test('legacy boolean family pauses match scheduler dispatch and remain isolated to the current workspace', () => {
  const a = scope(), b = scope('b')
  const pausedArray = Object.assign([], { paused: true })
  a.bootstrap.workspace.metadata = { familyPauses: {
    codex: true, claude: false, antigravity: { paused: true, until: '2020-01-01' },
    inactive: { paused: false }, missing: {}, malformed: 'true', list: pausedArray
  } }
  b.bootstrap.workspace.metadata = { familyPauses: { claude: true } }
  const families = Object.keys(a.bootstrap.workspace.metadata.familyPauses as object)
  const active = families.filter(family => readWorkspaceFamilyPause(a.bootstrap.workspace, family))
  const model = projectReleaseReport([], { namespace: 'work', workspaceIds: new Set(['a']), operationalScopes: [a, b], nowMs: now })
  assert.deepEqual(active, ['codex', 'antigravity'])
  assert.deepEqual(model.operationalHolds.map(row => row.id), active.map(family => `family:a:${family}`))
  assert.equal(model.operationalHolds[0].status, 'paused for future dispatch')
  assert.equal(model.operationalHolds[0].next, 'Operator to resume this family')
  assert.match(model.operationalHolds[1].next, /stored until note does not lift it automatically/)
  assert.equal(model.agentHolds.length, 0)
})

test('missing attention signals produce fail-closed unknown operational hold, preventing zero holds from implying execution permission', () => {
  const a = scope('a')
  // Simulate attention unavailable (e.g. timeout or error)
  a.attention = null
  const model = projectReleaseReport([], { namespace: 'work', workspaceIds: new Set(['a']), operationalScopes: [a], nowMs: now })
  assert.equal(model.operationalHolds.length, 1)
  assert.equal(model.operationalHolds[0].id, 'attention:unavailable:a')
  assert.equal(model.operationalHolds[0].status, 'unknown (fail-closed)')
  assert.match(model.operationalHolds[0].title, /attention signals unavailable/)
  assert.match(model.operationalHolds[0].next, /Do not treat absence of signals as execution permission/)
})
