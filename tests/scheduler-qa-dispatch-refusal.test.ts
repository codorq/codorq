import test from 'node:test'
import assert from 'node:assert/strict'
import {
  selectRoleReadyWakeCandidate,
  summarizeWakeRefusalReason,
  formatWakeRefusalNotes
} from '../src/core/scheduler-wake.js'

// Defect bc779c10: a ready_for_qa task with a live, bound, idle qa agent was left silently
// unassigned. Every rejection inside the candidate scan was a bare `return null`, so the
// caller could not tell "no agent qualified, and here is why" from "nothing to do".

const graph = (tasks: any[]) => ({ list: null, tasks, dependencies: [] }) as any

const qaTask = (overrides: Record<string, unknown> = {}) => ({
  id: 'task-oom',
  title: 'Bound operator-web memory growth',
  status: 'ready_for_qa',
  priority: 0,
  complexity: 4,
  // Stale requiredRoles on purpose: the implied role for ready_for_qa must win.
  metadata: { workspaceId: 'ws-1', requiredRoles: ['dev'] },
  dependsOn: [],
  blockedBy: [],
  isReady: true,
  ...overrides
}) as any

const agent = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  family: 'antigravity',
  roles: ['qa'],
  status: 'idle',
  displayName: id,
  registeredAt: '2026-09-01T00:00:00.000Z',
  updatedAt: '2026-09-01T00:00:00.000Z',
  metadata: {},
  ...overrides
}) as any

const binding = (agentId: string, pane: number) => ({
  id: `binding-${agentId}`,
  workspaceId: 'ws-1',
  agentId,
  sessionId: `sess-${agentId}`,
  status: 'live',
  tmuxSessionName: 'tns-codorq',
  tmuxWindowIndex: 1,
  tmuxPaneIndex: pane,
  createdAt: '2026-09-01T00:00:00.000Z',
  updatedAt: '2026-09-01T00:00:00.000Z'
}) as any

function select(input: Record<string, unknown>, refusals?: Map<string, string>) {
  const task = (input.task as any) ?? qaTask()
  return selectRoleReadyWakeCandidate({
    task,
    graph: graph([task]),
    workspace: null,
    bindings: (input.bindings as any) ?? [binding('ag-alpha', 4)],
    agents: (input.agents as any) ?? [agent('ag-alpha')],
    agentRoutingScores: new Map([['ag-alpha', 4]]),
    occupiedAgentIds: (input.occupiedAgentIds as any) ?? new Set(),
    ...(input.pausedFamilies ? { pausedFamilies: input.pausedFamilies as any } : {}),
    ...(input.dispatchDiagnostics ? { dispatchDiagnostics: input.dispatchDiagnostics as any } : {}),
    ...(refusals ? { refusals } : {})
  })
}

test('the d1374f16 shape routes: idle bound antigravity qa agent wins ready_for_qa', () => {
  const selected = select({})
  assert.equal(selected?.agent.id, 'ag-alpha', 'an eligible idle QA agent must be selected')
  assert.equal(selected?.target, 'tns-codorq:1.4')
})

test('an unroutable ready_for_qa task reports why instead of failing silently', () => {
  const refusals = new Map<string, string>()
  const selected = select({ agents: [agent('ag-alpha', { metadata: { paused: true } })] }, refusals)

  assert.equal(selected, null)
  assert.equal(refusals.get('ag-alpha'), 'agent_paused')
  assert.equal(summarizeWakeRefusalReason(refusals), 'agent_paused')
  assert.match(formatWakeRefusalNotes(refusals), /ag-alpha: agent_paused/)
})

test('separation of duties is reported as its own reason, not silence', () => {
  const refusals = new Map<string, string>()
  const task = qaTask({
    metadata: {
      workspaceId: 'ws-1',
      requiredRoles: ['dev'],
      routing: { implementationAssignedAgentId: 'ag-alpha' },
      lastImplementerAgentId: 'ag-alpha'
    }
  })
  const selected = select({ task }, refusals)

  assert.equal(selected, null, 'the implementer must not QA its own work')
  assert.match(refusals.get('ag-alpha') ?? '', /separation_of_duties/)
})

test('a missing live binding is reported rather than skipped', () => {
  const refusals = new Map<string, string>()
  const selected = select({ bindings: [] }, refusals)

  assert.equal(selected, null)
  assert.equal(refusals.get('ag-alpha'), 'no_live_terminal_binding')
})

test('a non-dispatchable agent reports the underlying diagnostic reason', () => {
  const refusals = new Map<string, string>()
  const selected = select({
    dispatchDiagnostics: new Map([['ag-alpha', { reason: 'busy_agent_work_visible', details: {} }]])
  }, refusals)

  assert.equal(selected, null)
  assert.equal(refusals.get('ag-alpha'), 'not_dispatchable_busy_agent_work_visible')
})

test('an unavailable family is reported as a family-level refusal', () => {
  const refusals = new Map<string, string>()
  const selected = select({ pausedFamilies: new Set(['antigravity']) }, refusals)

  assert.equal(selected, null)
  // Reuses the existing wake-refusal taxonomy spelling so both stages read the same.
  assert.equal(refusals.get('ag-alpha'), 'agent_family_paused:antigravity')
})

test('distinct causes across agents summarize as mixed rather than one arbitrary winner', () => {
  const refusals = new Map<string, string>()
  const selected = select({
    agents: [agent('ag-alpha', { metadata: { paused: true } }), agent('ag-beta', { roles: ['dev'] })],
    bindings: [binding('ag-alpha', 4), binding('ag-beta', 5)]
  }, refusals)

  assert.equal(selected, null)
  assert.equal(refusals.get('ag-alpha'), 'agent_paused')
  assert.equal(refusals.get('ag-beta'), 'role_mismatch')
  assert.equal(summarizeWakeRefusalReason(refusals), 'mixed_refusals')
})

test('an empty scan set is distinguishable from a set that refused', () => {
  assert.equal(summarizeWakeRefusalReason(new Map()), 'no_agents_in_scan')
  assert.match(formatWakeRefusalNotes(new Map()), /scan set was empty/)
})
