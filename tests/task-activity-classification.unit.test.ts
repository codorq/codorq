import test from 'node:test'
import assert from 'node:assert/strict'
import {
  readInProgressEvidenceWindowMs,
  readInProgressExecutionSummary,
  readStaleInProgressState,
  type TaskActivityClassification,
  type TaskActivityContext
} from '../src/core/task-execution-tracking.js'
import type { TaskRecord } from '../src/core/task-record-types.js'

// One fixed clock and plain records only: no service, database, registration or native fixture.
const NOW_MS = Date.parse('2026-10-23T06:00:00.000Z')
const WINDOW_MS = 90_000
const isoAgo = (ageMs: number) => new Date(NOW_MS - ageMs).toISOString()

function binding(status: 'live' | 'stale'): NonNullable<TaskActivityContext['terminalBinding']> {
  return {
    id: 'binding', workspaceId: 'workspace', agentId: 'agent', status,
    createdAt: isoAgo(3_600_000), updatedAt: isoAgo(0), lastHeartbeatAt: isoAgo(0)
  }
}

function agent(status: 'active' | 'expired' | 'transport_dead'): NonNullable<TaskActivityContext['assignedAgent']> {
  return {
    id: 'agent', agentInstanceId: 'agent', workspaceId: 'workspace', family: 'codex',
    displayName: 'agent', logicalName: 'agent', operatorLabel: 'agent', roles: ['dev'],
    isLead: false, isLive: status === 'active', status,
    registeredAt: isoAgo(3_600_000), lastHeartbeatAt: isoAgo(0),
    metadata: { activityUpdatedAt: isoAgo(0) }
  }
}

interface Scenario {
  name: string
  ageMs: number
  lastActivityAgeMs?: number
  windowMs?: number
  context?: TaskActivityContext
  classification: TaskActivityClassification
  stale: boolean
}

const scenarios: Scenario[] = [
  {
    name: 'first five seconds without evidence are unknown, not stalled',
    ageMs: 5_000, classification: 'silent_in_progress', stale: false
  },
  {
    name: '150 seconds of code reading with no observation requests evidence, not interruption',
    ageMs: 150_000, classification: 'silent_in_progress', stale: true
  },
  {
    name: '150 seconds with visible work stays active despite a stale binding and no task write',
    ageMs: 150_000, context: { hasVisibleAgentWork: true, terminalBinding: binding('stale') },
    classification: 'active_working', stale: false
  },
  {
    name: 'fresh task ping wins on a one-hour-old stage',
    ageMs: 3_600_000, lastActivityAgeMs: 10_000, context: { hasVisibleAgentWork: false },
    classification: 'active_working', stale: false
  },
  {
    name: 'live binding at 150 seconds is liveness, not task progress',
    ageMs: 150_000, context: { terminalBinding: binding('live') },
    classification: 'alive_no_task_evidence', stale: true
  },
  {
    name: 'live binding after an hour still does not establish progress or abandonment',
    ageMs: 3_600_000, context: { terminalBinding: binding('live'), hasVisibleAgentWork: false },
    classification: 'alive_no_task_evidence', stale: true
  },
  {
    name: 'no visible work at 150 seconds is too early to label stalled',
    ageMs: 150_000, context: { hasVisibleAgentWork: false, terminalBinding: binding('stale') },
    classification: 'silent_in_progress', stale: true
  },
  {
    name: 'observed inactivity one millisecond before ten minutes remains silent',
    ageMs: 599_999, context: { hasVisibleAgentWork: false },
    classification: 'silent_in_progress', stale: true
  },
  {
    name: 'ten-minute gap plus inactive observation and no live binding warns stalled',
    ageMs: 600_000, context: { hasVisibleAgentWork: false },
    classification: 'stalled', stale: true
  },
  {
    name: 'configured fifteen-minute window postpones attention at ten minutes',
    ageMs: 600_000, windowMs: 900_000, context: { hasVisibleAgentWork: false },
    classification: 'silent_in_progress', stale: false
  },
  {
    name: 'configured fifteen-minute boundary admits the inactive warning',
    ageMs: 900_000, windowMs: 900_000, context: { hasVisibleAgentWork: false },
    classification: 'stalled', stale: true
  },
  {
    name: 'freshness lasts until one millisecond before its boundary',
    ageMs: 3_600_000, lastActivityAgeMs: 89_999,
    classification: 'active_working', stale: false
  },
  {
    name: 'freshness boundary requests evidence without calling a stall',
    ageMs: 3_600_000, lastActivityAgeMs: 90_000, context: { hasVisibleAgentWork: false },
    classification: 'silent_in_progress', stale: true
  },
  {
    name: 'old stage age cannot replace the gap since its last useful activity',
    ageMs: 3_600_000, lastActivityAgeMs: 599_999, context: { hasVisibleAgentWork: false },
    classification: 'silent_in_progress', stale: true
  },
  {
    name: 'ten minutes since the last useful activity permits inactive warning',
    ageMs: 3_600_000, lastActivityAgeMs: 600_000, context: { hasVisibleAgentWork: false },
    classification: 'stalled', stale: true
  },
  {
    name: 'one day without an observation still does not prove a stall',
    ageMs: 86_400_000, classification: 'silent_in_progress', stale: true
  },
  {
    name: 'ended agent at 150 seconds retains the conservative warning floor',
    ageMs: 150_000, context: { assignedAgent: agent('expired') },
    classification: 'silent_in_progress', stale: true
  },
  {
    name: 'ended agent after ten minutes supplies an inactive observation',
    ageMs: 600_000, context: { assignedAgent: agent('expired') },
    classification: 'stalled', stale: true
  },
  {
    name: 'transport-dead agent after ten minutes supplies an inactive observation',
    ageMs: 600_000, context: { assignedAgent: agent('transport_dead') },
    classification: 'stalled', stale: true
  },
  {
    name: 'passive heartbeat with unknown work never fabricates progress',
    ageMs: 600_000, context: { assignedAgent: agent('active') },
    classification: 'silent_in_progress', stale: true
  },
  {
    name: 'evidence predating this stage is not fresh task progress',
    ageMs: 150_000, lastActivityAgeMs: 600_000,
    classification: 'silent_in_progress', stale: true
  }
]

for (const scenario of scenarios) {
  test(scenario.name, () => {
    const task: TaskRecord = {
      id: 'task', listId: 'work::workspace-workspace', title: 'Read code',
      status: 'in_progress', priority: 2, complexity: 2,
      createdAt: isoAgo(scenario.ageMs), updatedAt: isoAgo(0),
      metadata: {
        assignedAgentId: 'agent',
        execution: {
          inProgressSince: isoAgo(scenario.ageMs),
          ...(scenario.lastActivityAgeMs === undefined ? {} : {
            lastActivityAt: isoAgo(scenario.lastActivityAgeMs),
            lastActivitySource: 'task_activity_ping'
          })
        }
      }
    }
    const context = scenario.context ?? {}
    const before = structuredClone({ task, context })
    const windowMs = scenario.windowMs ?? WINDOW_MS
    const summary = readInProgressExecutionSummary(task, windowMs, NOW_MS, context)
    const warning = readStaleInProgressState(task, windowMs, NOW_MS, context)
    const hasUsefulEvidence = scenario.lastActivityAgeMs !== undefined &&
      scenario.lastActivityAgeMs <= scenario.ageMs

    assert.ok(summary)
    assert.equal(summary.classification, scenario.classification)
    assert.equal(summary.staleInProgress, scenario.stale)
    assert.equal(summary.needsFirstEvidence, !hasUsefulEvidence)
    assert.equal(warning === null, !scenario.stale)
    if (warning) {
      assert.equal(warning.classification, summary.classification)
      assert.equal(warning.recoveryDisabled, true)
    }
    if (scenario.classification === 'silent_in_progress' || scenario.classification === 'alive_no_task_evidence') {
      assert.match(summary.recommendedAction ?? '', /progress is unknown/)
      assert.doesNotMatch(summary.recommendedAction ?? '', /Esc|Ctrl-C|\/compress|\/compact/)
      if (warning) assert.doesNotMatch(warning.recommendedAction ?? '', /Esc|Ctrl-C|\/compress|\/compact/)
    }
    if (!hasUsefulEvidence) {
      assert.equal(summary.firstWorkEvidenceAt, undefined)
      assert.equal(summary.lastActivityAt, scenario.lastActivityAgeMs === undefined ? undefined : isoAgo(scenario.lastActivityAgeMs))
    }
    assert.deepEqual({ task, context }, before, 'classification must not mutate task or observation evidence')
  })
}

test('existing workspace evidence-window settings retain their default and aliases', () => {
  assert.equal(readInProgressEvidenceWindowMs(undefined), WINDOW_MS)
  assert.equal(readInProgressEvidenceWindowMs({ execution: { inProgressEvidenceWindowMs: 900_000 } }), 900_000)
  assert.equal(readInProgressEvidenceWindowMs({ execution: { inProgressEvidenceWindowSeconds: 900 } }), 900_000)
})
