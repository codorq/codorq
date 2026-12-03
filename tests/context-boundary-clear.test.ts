// Task 335608b6: "clear between tasks, compact inside one". Covers the boundary predicate, the
// separate boundary threshold/floor, and both consumers of the boundary state (the pct-driven
// policy path and the hard-wall recovery path).
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_CONTEXT_POLICY,
  CONTEXT_RESET_USAGE_MAX_AGE_MS,
  contextRetentionCompactDeferralReason,
  contextResetUsageIsFresh,
  evaluateTaskBoundaryState,
  taskBoundaryStatesByAgent,
  evaluateContextPolicyDecision,
  evaluateAndInjectContextPolicyAsync,
  formatClearDirective,
  resolveFamilyClearCommand,
  resolveFamilyCompactCommand,
  resolveFamilyContextPolicy,
  type ContextPolicy,
  type ContextPolicyDeps,
  type LastContextDirective
} from '../src/core/context-policy.js'
import {
  evaluateContextStallRecovery,
  evaluateAndRecoverContextStallsAsync,
  CONTEXT_CLEAR_RESUME_PROMPT,
  CONTEXT_STALL_RESUME_PROMPT,
  type ContextStallRecoveryDeps,
  type ContextStallRecoveryState
} from '../src/core/context-stall-recovery.js'
import { normalizeStatusStageRoutingMetadata } from '../src/core/task-stage-routing.js'
import { occupiedAgentIdsForDispatchFromGraph, occupiedAgentIdsFromGraph } from '../src/core/task-visibility.js'
import { agentIdsHoldingRecoverableWorkFromGraph } from '../src/core/scheduler-wake.js'
import { readStringValue } from '../src/core/metadata-utils.js'
import { buildUsageBaseline } from '../src/core/context-usage-relief.js'
import { formatAgentCheckpointBlock } from '../scripts/lib/format-checkpoint.mjs'

// This file tests the relationships between the thresholds, not the product defaults: its numbers
// assume soft 80 / hard 90 / boundary 45. Task 613efd11 moved the product default soft threshold to
// 60, which made "60% mid-task is below soft" false under defaults while changing nothing this file
// is about, so the thresholds are pinned here explicitly.
const POLICY: ContextPolicy = { ...DEFAULT_CONTEXT_POLICY, softPct: 80, leadSoftPct: 80, hardPct: 90, boundaryClearPct: 45 }
// As stored workspace metadata, the Claude family pins the same thresholds so its 50% product
// preset (task 47f62a17) does not replace the values these orchestrator cases exercise.
const WORKSPACE_POLICY = { ...POLICY, families: { claude: { softPct: 80, leadSoftPct: 80, boundaryClearPct: 45, waitingCompactPct: 80 } } }
const NOW = 1_700_000_000_000

test('automatic reset usage must be fresh for the acknowledged checkpoint and current reset epoch', () => {
  const model = 'claude-opus-5'
  const baselineSample = {
    source: 'claude-transcript' as const,
    windowTokens: 1_000_000,
    usedTokens: 551_300,
    pct: 55.13,
    measuredAt: new Date(NOW - 30_000).toISOString(),
    sourceEventAt: new Date(NOW - 30_000).toISOString()
  }
  const baseline = buildUsageBaseline(baselineSample, model)!
  const checkpointAt = new Date(NOW - 20_000).toISOString()
  const fresh = {
    ...baselineSample,
    usedTokens: 860_000,
    pct: 86,
    measuredAt: new Date(NOW - 5_000).toISOString(),
    sourceEventAt: new Date(NOW - 5_000).toISOString()
  }
  assert.equal(contextResetUsageIsFresh({ sample: fresh, model, nowMs: NOW, baseline, checkpointAt }), true)
  assert.equal(contextResetUsageIsFresh({ sample: fresh, model, nowMs: NOW, baseline, checkpointAt, fenceAtMs: NOW - 6_000 }), true)
  assert.equal(contextResetUsageIsFresh({ sample: fresh, model, nowMs: NOW, baseline, checkpointAt, fenceAtMs: NOW - 4_000 }), false)

  const retained32 = {
    ...fresh,
    usedTokens: 320_000,
    pct: 32,
    measuredAt: new Date(NOW - 1_000).toISOString(),
    sourceEventAt: new Date(NOW - 60 * 60_000).toISOString()
  }
  assert.equal(contextResetUsageIsFresh({ sample: retained32, model, nowMs: NOW, baseline, checkpointAt }), false,
    'freshly reread old 32% telemetry cannot authorize a reset')
  assert.equal(contextResetUsageIsFresh({ sample: fresh, model, nowMs: NOW, baseline, checkpointAt: new Date(NOW).toISOString() }), false)
  assert.equal(contextResetUsageIsFresh({ sample: fresh, model: 'different-model', nowMs: NOW, baseline, checkpointAt }), false)
  assert.equal(contextResetUsageIsFresh({ sample: { ...fresh, sourceEventAt: new Date(NOW + 1).toISOString() }, model, nowMs: NOW }), false)
  assert.equal(contextResetUsageIsFresh({ sample: undefined, model, nowMs: NOW }), false)
  assert.ok(CONTEXT_RESET_USAGE_MAX_AGE_MS >= 60_000)
})

test('a pre-existing ready compact cycle cannot bypass unfinished-task retention', () => {
  const unfinished = { atBoundary: false, reason: 'unfinished_contributed_task' }
  const waitingCompactPct = DEFAULT_CONTEXT_POLICY.waitingCompactPct
  const hardPct = DEFAULT_CONTEXT_POLICY.hardPct
  assert.equal(waitingCompactPct, 80, 'the product default waiting-task compact threshold is 80%')
  for (const pct of [50, 75, 79.99]) {
    assert.equal(contextRetentionCompactDeferralReason({ pct, waitingCompactPct, hardPct, boundary: unfinished, taskVisibilityComplete: true }),
      'unfinished_task_retention', `${pct}% keeps the acknowledged cycle ready for later reevaluation`)
  }
  assert.equal(contextRetentionCompactDeferralReason({ pct: 80, waitingCompactPct, hardPct, boundary: unfinished, taskVisibilityComplete: true }), null,
    'at the effective waiting-task threshold the compact may proceed')
  assert.equal(contextRetentionCompactDeferralReason({ pct: 84.99, waitingCompactPct: 85, hardPct, boundary: unfinished, taskVisibilityComplete: true }),
    'unfinished_task_retention', 'an explicit 85% override is respected below it')
  assert.equal(contextRetentionCompactDeferralReason({ pct: 85, waitingCompactPct: 85, hardPct, boundary: unfinished, taskVisibilityComplete: true }), null,
    'and releases at it')
  assert.equal(contextRetentionCompactDeferralReason({ pct: 75, waitingCompactPct, hardPct, boundary: unfinished, taskVisibilityComplete: false }),
    'task_visibility_unknown', 'an incomplete fresh snapshot cannot authorize a low-threshold compact')
  assert.equal(contextRetentionCompactDeferralReason({
    pct: 75,
    waitingCompactPct,
    hardPct,
    boundary: { atBoundary: true, reason: 'boundary_no_active_stage_with_handoff' },
    taskVisibilityComplete: true
  }), null, 'completed contributions keep the configured compact and clear policies')
  // A waiting threshold above the hard threshold must not retain where the decision says hard.
  assert.equal(contextRetentionCompactDeferralReason({ pct: 95, waitingCompactPct: 100, hardPct: 90, boundary: unfinished, taskVisibilityComplete: true }), null,
    'the hard threshold releases a ready compact even below a higher waiting threshold')
  assert.equal(contextRetentionCompactDeferralReason({ pct: 89.99, waitingCompactPct: 100, hardPct: 90, boundary: unfinished, taskVisibilityComplete: true }),
    'unfinished_task_retention', 'and retention still holds below both')
  assert.equal(contextRetentionCompactDeferralReason({ pct: 90, waitingCompactPct: 100, hardPct: 90, boundary: unfinished, taskVisibilityComplete: false }), null,
    'unknown visibility cannot hold a compact at the hard threshold')
})

// Same shape as tests/context-stall-recovery.unit.test.ts: a real captured footer, because the
// wall detector reads the lines below the wall as strictly as the lines above it.
const LIVE_FOOTER = [
  '✻ Cogitated for 13m 31s',
  '───────────────────────────────────────────────────────────────',
  '❯ ',
  '───────────────────────────────────────────────────────────────',
  '   [Opus 5] 📁 codorq | 🌿 main ~1',
  '  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents'
]
const STALLED_PANE = [
  '  ⎿  Context limit reached · /compact or /clear to continue',
  ...LIVE_FOOTER
].join('\n')
const IDLE_PANE = ['  ⎿  done', ...LIVE_FOOTER].join('\n')

// Shaped like a task the real stage router just left behind: a `ready_for_review` handoff has NO
// assignedAgentId (the router clears it) and names the agent that acted through
// lastImplementerAgentId. Fixtures that kept assignedAgentId set here hid the attribution bug.
const boundaryTask = (over: Record<string, unknown> = {}) => ({
  status: 'done',
  updatedAt: '2026-08-05T10:00:00.000Z',
  metadata: { lastImplementerAgentId: 'agent-1', evidence: { branch: 'feat/x', commit: 'abc123' } },
  ...over
})

test('dispatch availability for a held claim does not authorize clear or lower-threshold compact', () => {
  const held = boundaryTask({ id: 'held-qa', status: 'qa_in_progress', releaseExecution: 'hold',
    metadata: { assignedAgentId: 'held-agent', lastImplementerAgentId: 'author', handoff: 'Wait for release' } })
  const handedOff = boundaryTask({ id: 'held-review', status: 'ready_for_review', releaseExecution: 'hold',
    metadata: { lastImplementerAgentId: 'handoff-author', handoff: 'Review pending' } })
  const g = { tasks: [held, handedOff], dependencies: [], list: null } as any
  assert.equal(occupiedAgentIdsForDispatchFromGraph(g).has('held-agent'), false)
  assert.equal(occupiedAgentIdsFromGraph(g).has('held-agent'), true)
  const recoverable = agentIdsHoldingRecoverableWorkFromGraph(g)
  assert.equal(recoverable.has('held-agent'), true)
  assert.equal(recoverable.has('handoff-author'), true)
  const boundaries = taskBoundaryStatesByAgent(g.tasks)
  for (const id of ['held-agent', 'author', 'handoff-author']) {
    const boundary = boundaries.get(id)
    assert.equal(boundary?.atBoundary, false, id)
    assert.equal(boundary?.reason, 'unfinished_contributed_task', id)
    assert.equal(contextRetentionCompactDeferralReason({ pct: 75, waitingCompactPct: DEFAULT_CONTEXT_POLICY.waitingCompactPct, hardPct: DEFAULT_CONTEXT_POLICY.hardPct, boundary, taskVisibilityComplete: true }),
      'unfinished_task_retention', id)
  }
})

test('AC1: boundary predicate — every contributed task must be terminal and the latest write must persist a handoff', () => {
  assert.deepEqual(evaluateTaskBoundaryState([]), { atBoundary: false, reason: 'no_agent_tasks' })

  for (const status of ['in_progress', 'review_in_progress', 'qa_in_progress', 'ready_for_review', 'ready_for_qa', 'tested', 'qa_failed', 'blocked', 'changes_required']) {
    const state = evaluateTaskBoundaryState([boundaryTask(), boundaryTask({ status })])
    assert.equal(state.atBoundary, false, `${status} must never be a boundary`)
    assert.equal(state.reason, 'unfinished_contributed_task')
  }

  // Latest write persisted nothing -> not a boundary, even though no stage is active.
  assert.deepEqual(
    evaluateTaskBoundaryState([boundaryTask({ metadata: { assignedAgentId: 'agent-1' } })]),
    { atBoundary: false, reason: 'no_persisted_handoff' }
  )
  // Empty evidence object does not count as persisted.
  assert.equal(
    evaluateTaskBoundaryState([boundaryTask({ metadata: { assignedAgentId: 'agent-1', evidence: {} } })]).atBoundary,
    false
  )

  for (const key of ['evidence', 'handoff', 'qaEvidence', 'reviewEvidence', 'implementationNotes']) {
    const state = evaluateTaskBoundaryState([
      boundaryTask({ metadata: { assignedAgentId: 'agent-1', [key]: key === 'evidence' ? { commit: 'a' } : 'done' } })
    ])
    assert.equal(state.atBoundary, true, `${key} is a persisted handoff`)
    assert.equal(state.reason, 'boundary_no_active_stage_with_handoff')
  }

  // Only the most recent task write decides; an older unpersisted task does not veto it.
  assert.equal(
    evaluateTaskBoundaryState([
      boundaryTask({ status: 'cancelled', updatedAt: '2026-08-01T00:00:00.000Z', metadata: { assignedAgentId: 'agent-1' } }),
      boundaryTask()
    ]).atBoundary,
    true
  )
})

test('taskBoundaryStatesByAgent attributes a task to its assignee AND to whoever last acted on it', () => {
  const map = taskBoundaryStatesByAgent([
    boundaryTask(),
    boundaryTask({ status: 'in_progress', metadata: { assignedAgentId: 'agent-2' } }),
    boundaryTask({ metadata: {} })
  ])
  // agent-1 handed off, so it holds no assignment — it is nameable only as the last actor.
  assert.equal(map.get('agent-1')?.atBoundary, true)
  assert.equal(map.get('agent-2')?.atBoundary, false)
  // A task naming nobody cannot make any pane a boundary, and leaves no entry behind.
  assert.equal(map.size, 2)
  // A pane with no entry at all is "unknown", which the callers resolve to the compact path.
  assert.equal(map.get('agent-3'), undefined)
})

test('the full contribution lineage stays protected across review, QA, and reassignment', () => {
  const reviewerHandoff = taskBoundaryStatesByAgent([
    {
      status: 'ready_for_qa',
      updatedAt: '2026-08-05T10:00:00.000Z',
      metadata: { lastReviewerAgentId: 'reviewer-1', reviewEvidence: 'accept' }
    }
  ])
  assert.equal(reviewerHandoff.get('reviewer-1')?.atBoundary, false)
  assert.equal(reviewerHandoff.get('reviewer-1')?.reason, 'unfinished_contributed_task')

  const reassigned = taskBoundaryStatesByAgent([{
    status: 'ready_for_qa',
    metadata: {
      assignedAgentId: 'qa-2',
      lastImplementerAgentId: 'author-1',
      lastReviewerAgentId: 'reviewer-1',
      qaAssignedAgentId: 'qa-2',
      evidence: { commit: 'abc123' }
    }
  }])
  for (const id of ['author-1', 'reviewer-1', 'qa-2']) {
    assert.equal(reassigned.get(id)?.atBoundary, false, `${id} retains the unfinished-task veto`)
  }

  const partial = taskBoundaryStatesByAgent([boundaryTask()], false)
  assert.equal(partial.get('agent-1')?.atBoundary, false)
  assert.equal(partial.get('agent-1')?.reason, 'task_visibility_incomplete')

  const completedTask = {
    id: 'integrated-task',
    status: 'done',
    metadata: {
      sourceSodActors: { implementers: ['source-dev'], reviewers: ['source-reviewer'] },
      lastImplementerAgentId: 'integrator',
      evidence: { commit: 'abc123' }
    }
  }
  assert.equal(taskBoundaryStatesByAgent([completedTask]).get('integrator')?.atBoundary, true)
  const finding = taskBoundaryStatesByAgent([completedTask], true, [{ taskId: 'integrated-task', authorAgentId: 'finding-author' }])
  for (const id of ['source-dev', 'source-reviewer', 'integrator', 'finding-author']) {
    assert.equal(finding.get(id)?.atBoundary, false, `${id} retains context while a finding is open`)
    assert.equal(finding.get(id)?.reason, 'unfinished_contributed_task')
  }

  const qaHandoff = taskBoundaryStatesByAgent([
    {
      status: 'done',
      updatedAt: '2026-08-05T10:00:00.000Z',
      metadata: { lastQaAgentId: 'qa-1', qaEvidence: 'pass' }
    }
  ])
  assert.equal(qaHandoff.get('qa-1')?.atBoundary, true)

  // Handing one task off does NOT make a pane a boundary while it still holds an active stage:
  // it is attributed both tasks and the active one vetoes.
  const busy = taskBoundaryStatesByAgent([
    boundaryTask({ metadata: { lastImplementerAgentId: 'agent-1', evidence: { commit: 'a' } } }),
    {
      status: 'review_in_progress',
      updatedAt: '2026-08-05T11:00:00.000Z',
      metadata: { assignedAgentId: 'agent-1' }
    }
  ])
  assert.equal(busy.get('agent-1')?.atBoundary, false)
  assert.equal(busy.get('agent-1')?.reason, 'unfinished_contributed_task')
})

// Regression for the fixture gap that let the attribution bug ship: drive a task through the REAL
// stage router (claim -> handoff) instead of hand-writing the post-handoff metadata, and assert
// the handing-off agent is the one the boundary map names.
test('a task routed through the real router retains its handing-off agent until whole-task completion', () => {
  const claimed = normalizeStatusStageRoutingMetadata(
    { namespace: 'work', requiredRoles: ['dev'] },
    'ready',
    'in_progress',
    'agent-impl',
    undefined,
    'cl-impl',
    () => true,
    true
  )
  assert.equal(readStringValue(claimed?.assignedAgentId), 'agent-impl', 'claim assigns the actor')

  const handedOff = normalizeStatusStageRoutingMetadata(
    { ...(claimed || {}), evidence: { branch: 'feat/x', commit: 'abc123' } },
    'in_progress',
    'ready_for_review',
    'agent-impl',
    undefined,
    'cl-impl',
    () => true,
    true
  )
  // The property that broke the feature: the router really does clear the assignment on handoff.
  assert.equal(readStringValue(handedOff?.assignedAgentId), undefined, 'handoff clears assignedAgentId')

  const map = taskBoundaryStatesByAgent([
    { status: 'ready_for_review', updatedAt: '2026-08-05T10:00:00.000Z', metadata: handedOff }
  ])
  assert.equal(map.get('agent-impl')?.atBoundary, false, 'the agent still owes review/findings context')
  assert.equal(map.get('agent-impl')?.reason, 'unfinished_contributed_task')
})

test('AC3/AC4: the boundary threshold is both the trigger and the floor, and outranks soft/hard', () => {
  const atBoundary = { atBoundary: true, reason: 'boundary_no_active_stage_with_handoff' }
  const midTask = { atBoundary: false, reason: 'unfinished_contributed_task' }

  // Boundary, at/above the boundary threshold -> clear, at any pct including past hardPct.
  for (const pct of [45, 60, 82, 91, 99]) {
    const d = evaluateContextPolicyDecision({ pct, isLead: false, policy: POLICY, boundary: atBoundary, nowMs: NOW })
    assert.equal(d.action, 'clear', `pct ${pct} at a boundary must clear, not compact`)
    assert.equal(d.threshold, POLICY.boundaryClearPct)
    assert.equal(d.reason, 'boundary_clear_threshold')
  }

  // Below the floor there is nothing worth reclaiming: a clear would only cost a cache reset.
  const low = evaluateContextPolicyDecision({ pct: 30, isLead: false, policy: POLICY, boundary: atBoundary, nowMs: NOW })
  assert.equal(low.action, 'none')
  assert.equal(low.reason, 'below_clear_floor')

  // An unfinished contribution keeps context below the effective waiting-task threshold (default 80%).
  const mid = evaluateContextPolicyDecision({ pct: 60, isLead: false, policy: POLICY, boundary: midTask, nowMs: NOW })
  assert.equal(mid.action, 'none')
  assert.equal(mid.reason, 'unfinished_task_retention')

  // Below 80 no ordinary compact fires; at/above it the configured soft/hard ladder applies.
  for (const pct of [50, 75, 79]) {
    assert.equal(evaluateContextPolicyDecision({ pct, isLead: false, policy: POLICY, boundary: midTask, nowMs: NOW }).action, 'none')
  }
  assert.equal(evaluateContextPolicyDecision({ pct: 80, isLead: false, policy: POLICY, boundary: midTask, nowMs: NOW }).action, 'soft')
  assert.equal(evaluateContextPolicyDecision({ pct: 91, isLead: false, policy: POLICY, boundary: midTask, nowMs: NOW }).action, 'hard')

  // An explicit override moves the release point; a waiting task never clears.
  const at85 = { ...POLICY, waitingCompactPct: 85 }
  assert.equal(evaluateContextPolicyDecision({ pct: 84, isLead: false, policy: at85, boundary: midTask, nowMs: NOW }).reason, 'unfinished_task_retention')
  assert.equal(evaluateContextPolicyDecision({ pct: 85, isLead: false, policy: at85, boundary: midTask, nowMs: NOW }).action, 'soft')
  for (const pct of [80, 85, 89]) {
    assert.notEqual(evaluateContextPolicyDecision({ pct, isLead: false, policy: at85, boundary: midTask, nowMs: NOW }).action, 'clear')
  }

  // A family waiting threshold above the effective hard threshold: the decision and an existing
  // ready compact cycle both release at hard, never retaining past it.
  const claude = resolveFamilyContextPolicy({ ...POLICY, families: { claude: { waitingCompactPct: 100 } } }, 'claude')
  assert.equal(claude.waitingCompactPct, 100)
  assert.equal(claude.hardPct, 90)
  const hardDecision = evaluateContextPolicyDecision({ pct: 95, isLead: false, policy: claude, boundary: midTask, nowMs: NOW })
  assert.equal(hardDecision.action, 'hard')
  assert.equal(contextRetentionCompactDeferralReason({ pct: 95, waitingCompactPct: claude.waitingCompactPct, hardPct: claude.hardPct,
    boundary: midTask, taskVisibilityComplete: true }), null, 'the ready cycle proceeds where the decision says hard')
  assert.equal(evaluateContextPolicyDecision({ pct: 89, isLead: false, policy: claude, boundary: midTask, nowMs: NOW }).reason, 'unfinished_task_retention')
  assert.equal(contextRetentionCompactDeferralReason({ pct: 89, waitingCompactPct: claude.waitingCompactPct, hardPct: claude.hardPct,
    boundary: midTask, taskVisibilityComplete: true }), 'unfinished_task_retention')

  // AC7: unknown boundary state resolves to the compact path, never to a clear.
  for (const boundary of [null, undefined]) {
    assert.equal(evaluateContextPolicyDecision({ pct: 60, isLead: false, policy: POLICY, boundary, nowMs: NOW }).action, 'none')
    assert.equal(evaluateContextPolicyDecision({ pct: 91, isLead: false, policy: POLICY, boundary, nowMs: NOW }).action, 'hard')
  }
  assert.equal(evaluateContextPolicyDecision({
    pct: 75, isLead: false, policy: POLICY,
    boundary: { atBoundary: false, reason: 'task_visibility_incomplete' }, nowMs: NOW
  }).reason, 'unfinished_task_retention', 'partial views do not turn a blocked clear into an early compact')
})

test('lead retains the compact ladder even at a confirmed task boundary', () => {
  const boundary = { atBoundary: true, reason: 'boundary_no_active_stage_with_handoff' }
  for (const pct of [45, 60, 79]) {
    assert.equal(evaluateContextPolicyDecision({ pct, isLead: true, policy: POLICY, boundary, nowMs: NOW }).action, 'none')
  }
  for (const pct of [80, 89, 90, 99]) {
    const decision = evaluateContextPolicyDecision({ pct, isLead: true, policy: POLICY, boundary, nowMs: NOW })
    assert.equal(decision.action, pct >= POLICY.hardPct ? 'hard' : 'soft')
    assert.equal(decision.threshold, pct >= POLICY.hardPct ? POLICY.hardPct : POLICY.leadSoftPct)
  }
  const cooldown = evaluateContextPolicyDecision({ pct: 82, isLead: true, policy: POLICY, boundary, nowMs: NOW, lastDirectiveAtMs: NOW - 1000 })
  assert.equal(cooldown.reason, 'cooldown')
})

test('an ignored clear directive can still escalate to a driven compact at the wall', () => {
  const atBoundary = { atBoundary: true, reason: 'boundary_no_active_stage_with_handoff' }
  const d = evaluateContextPolicyDecision({
    pct: 93, isLead: false, policy: POLICY, boundary: atBoundary,
    lastDirectiveAtMs: NOW - 60_000, lastDirectivePct: 93, lastDirectiveEscalated: false, nowMs: NOW
  })
  assert.equal(d.action, 'escalate')
  assert.equal(d.reason, 'hard_no_drop_escalation')

  // Below hardPct an ignored clear just waits out the cooldown.
  const cooling = evaluateContextPolicyDecision({
    pct: 60, isLead: false, policy: POLICY, boundary: atBoundary,
    lastDirectiveAtMs: NOW - 60_000, lastDirectivePct: 60, lastDirectiveEscalated: false, nowMs: NOW
  })
  assert.equal(cooling.action, 'none')
  assert.equal(cooling.reason, 'cooldown')
})

const binding = (over: Record<string, unknown> = {}) => ({
  id: 'binding-1',
  workspaceId: 'ws',
  agentId: 'agent-1',
  tmuxSessionName: 'tns-codorq',
  tmuxWindowIndex: 1,
  tmuxPaneIndex: 0,
  status: 'live',
  contextUsage: { pct: 60, calibrated: true },
  ...over
}) as never

const agent = (over: Record<string, unknown> = {}) => ({
  id: 'agent-1',
  workspaceId: 'ws',
  family: 'claude',
  status: 'active',
  displayName: 'cl-codorq-delta',
  roles: ['dev'],
  ...over
}) as never

test('AC2: the pct path injects the clear directive (not compact) for a boundary pane', async () => {
  const directives: Array<{ prompt: string; action: string }> = []
  const events: string[] = []
  const store = new Map<string, LastContextDirective>()
  const deps: ContextPolicyDeps = {
    now: () => NOW,
    getLastDirective: (id) => store.get(id),
    setLastDirective: (id, v) => store.set(id, v),
    getTaskBoundaryState: () => ({ atBoundary: true, reason: 'boundary_no_active_stage_with_handoff' }),
    injectCompactDirectiveAsync: async ({ prompt, action }) => {
      directives.push({ prompt, action })
      return { ok: true }
    },
    recordCompactDirectiveEventAsync: async ({ action, outcome }) => { events.push(`${action}:${outcome}`) }
  }

  await evaluateAndInjectContextPolicyAsync(deps, {
    workspace: { metadata: { contextPolicy: WORKSPACE_POLICY }, leadAgentId: null } as never,
    bindings: [binding()],
    agents: [agent()]
  })

  assert.equal(directives.length, 1)
  assert.equal(directives[0].action, 'clear')
  assert.match(directives[0].prompt, /^codorq-clear: 60% — capture_checkpoint /)
  assert.doesNotMatch(directives[0].prompt, /then run \/clear/)
  assert.deepEqual(events, ['clear:sent:no_cycle'])
  assert.deepEqual(store.get('agent-1'), { atMs: NOW, pct: 60, escalated: false })

  // The same pane mid-task at the same pct gets nothing at all.
  const midTaskDirectives: string[] = []
  await evaluateAndInjectContextPolicyAsync({
    ...deps,
    getLastDirective: () => undefined,
    setLastDirective: () => {},
    getTaskBoundaryState: () => ({ atBoundary: false, reason: 'active_stage_task' }),
    injectCompactDirectiveAsync: async ({ action }) => { midTaskDirectives.push(action); return { ok: true } }
  }, {
    workspace: { metadata: { contextPolicy: WORKSPACE_POLICY }, leadAgentId: null } as never,
    bindings: [binding()],
    agents: [agent()]
  })
  assert.deepEqual(midTaskDirectives, [])
})

// Task ab7a32c9: the orchestrator formatted every boundary directive with the default family, so a
// Codex pane was told to wait for the operator's /clear. Only Codex has its own copy; every other
// family keeps the operator-/clear directive.
test('the pct path formats the boundary clear directive for the pane agent family', async () => {
  const promptFor = async (family: string) => {
    const prompts: string[] = []
    await evaluateAndInjectContextPolicyAsync({
      now: () => NOW,
      getLastDirective: () => undefined,
      setLastDirective: () => {},
      getTaskBoundaryState: () => ({ atBoundary: true, reason: 'boundary_no_active_stage_with_handoff' }),
      injectCompactDirectiveAsync: async ({ prompt }) => { prompts.push(prompt); return { ok: true } },
      recordCompactDirectiveEventAsync: async () => {}
    }, {
      workspace: { metadata: { contextPolicy: WORKSPACE_POLICY }, leadAgentId: null } as never,
      bindings: [binding()],
      agents: [agent({ family })]
    })
    assert.equal(prompts.length, 1, `${family} gets exactly one directive`)
    return prompts[0]
  }

  const codex = await promptFor('codex')
  assert.match(codex, /^codorq-clear: context at 60%/)
  assert.match(codex, /capture_checkpoint \+ memory_post_status/)
  assert.match(codex, /Wait for runtime\/operator reset; then re-onboard with c\./)
  assert.ok(Buffer.byteLength(codex, 'utf8') <= 288, 'Codex checkpoint nudge fits its conservative composer budget')
  assert.doesNotMatch(codex, /operator's \/clear/)

  const claude = await promptFor('claude')
  assert.match(claude, /await operator \/clear, then c\./)
  assert.doesNotMatch(claude, /Codex reset/)

  for (const family of ['antigravity']) {
    assert.equal(await promptFor(family), formatClearDirective(60, family))
    assert.equal(await promptFor(family), claude, `${family} keeps the operator-/clear directive`)
  }
})

test('AC2: the hard-wall path drives /clear at a boundary and /compact mid-task', () => {
  const base = {
    stalled: true,
    compactPhase: 'unknown' as const,
    hasAssignedWork: true,
    paneBusy: false,
    hasCompactCommand: true,
    cooldownMs: 20 * 60_000,
    nowMs: NOW
  }
  const atBoundary = evaluateContextStallRecovery({ ...base, atBoundary: true, hasClearCommand: true })
  assert.equal(atBoundary.action, 'clear')
  assert.equal(atBoundary.reason, 'hard_context_limit_stall_at_boundary')

  assert.equal(evaluateContextStallRecovery({ ...base, atBoundary: true, hasClearCommand: true, isLead: true }).action, 'compact')
  assert.equal(evaluateContextStallRecovery({ ...base, atBoundary: true, hasClearCommand: true, hasCompactCommand: false, isLead: true }).reason, 'no_compact_command')

  assert.equal(evaluateContextStallRecovery({ ...base, atBoundary: false, hasClearCommand: true }).action, 'compact')
  // Unknown boundary or an unverified clear command both fall back to compact.
  assert.equal(evaluateContextStallRecovery({ ...base }).action, 'compact')
  assert.equal(evaluateContextStallRecovery({ ...base, atBoundary: true, hasClearCommand: false }).action, 'compact')

  // A family with a clear command but no compact command can still be recovered at a boundary.
  assert.equal(
    evaluateContextStallRecovery({ ...base, hasCompactCommand: false, atBoundary: true, hasClearCommand: true }).action,
    'clear'
  )
  assert.equal(
    evaluateContextStallRecovery({ ...base, hasCompactCommand: false, atBoundary: true, hasClearCommand: false }).reason,
    'no_compact_command'
  )
})

test('a driven clear needs no lifecycle confirmation and gets the re-onboarding nudge', () => {
  const state: ContextStallRecoveryState = { phase: 'clear_sent', atMs: NOW - 60 * 60_000 }
  const decision = evaluateContextStallRecovery({
    stalled: false,
    compactPhase: 'unknown',
    hasAssignedWork: true,
    paneBusy: false,
    hasCompactCommand: true,
    state,
    cooldownMs: 20 * 60_000,
    nowMs: NOW
  })
  assert.equal(decision.action, 'nudge')
  assert.equal(decision.reason, 'post_clear_resume')
  // A compact cycle still waits for its confirmed completion — the two are not interchangeable.
  const compactCycle = evaluateContextStallRecovery({
    stalled: false,
    compactPhase: 'unknown',
    hasAssignedWork: true,
    paneBusy: false,
    hasCompactCommand: true,
    state: { phase: 'compact_sent', atMs: NOW - 60 * 60_000 },
    cooldownMs: 20 * 60_000,
    nowMs: NOW
  })
  assert.equal(compactCycle.action, 'none')
  assert.equal(compactCycle.reason, 'compact_unconfirmed')
})

test('the hard-wall orchestrator drives the family clear command, then the clear resume prompt', async () => {
  assert.equal(resolveFamilyClearCommand('claude'), '/clear')
  assert.equal(resolveFamilyClearCommand('codex'), null)

  const driven: string[] = []
  const nudges: string[] = []
  const events: string[] = []
  const states = new Map<string, ContextStallRecoveryState>()
  let paneText = STALLED_PANE
  let now = NOW
  let clearAllowed = false
  const deps: ContextStallRecoveryDeps = {
    now: () => now,
    getRecoveryState: (id) => states.get(id),
    setRecoveryState: (id, v) => states.set(id, v),
    clearRecoveryState: (id) => { states.delete(id) },
    capturePaneText: () => paneText,
    isPaneBusy: () => false,
    hasAssignedWork: () => true,
    getTaskBoundaryState: () => ({ atBoundary: true, reason: 'boundary_no_active_stage_with_handoff' }),
    authorizeClearAsync: async ({ agent, binding }) => clearAllowed
      ? ({ ok: true, agent, binding })
      : ({ ok: false, reason: 'task_context_not_terminal' }),
    driveCompactCommandAsync: async ({ command }) => { driven.push(`compact:${command}`); return { ok: true } },
    driveClearCommandAsync: async ({ command }) => { driven.push(`clear:${command}`); return { ok: true } },
    sendResumeNudgeAsync: async ({ prompt }) => { nudges.push(prompt); return { ok: true } },
    recordRecoveryEventAsync: async ({ action, outcome }) => { events.push(`${action}:${outcome}`) }
  }
  const input = {
    workspace: { metadata: {} } as never,
    bindings: [binding({ contextUsage: undefined })],
    agents: [agent()]
  }

  await evaluateAndRecoverContextStallsAsync(deps, input)
  assert.deepEqual(driven, [], 'a stale boundary snapshot cannot authorize a clear')
  assert.deepEqual(events, ['detected:declined:task_context_not_terminal'])

  clearAllowed = true
  await evaluateAndRecoverContextStallsAsync(deps, input)
  assert.deepEqual(driven, ['clear:/clear'])
  assert.equal(states.get('agent-1')?.phase, 'clear_sent')
  assert.deepEqual(events, ['detected:declined:task_context_not_terminal', 'clear:clear_driven'])

  // Wall gone after the clear; the next tick past the cooldown continues the cleared pane.
  paneText = IDLE_PANE
  now = NOW + 21 * 60_000
  await evaluateAndRecoverContextStallsAsync(deps, input)
  assert.deepEqual(nudges, [CONTEXT_CLEAR_RESUME_PROMPT])
  assert.notEqual(CONTEXT_CLEAR_RESUME_PROMPT, CONTEXT_STALL_RESUME_PROMPT)
  assert.match(nudges[0], /^codorq-wake:/)
})

test('AC11: a cleared pane re-onboards from the checkpoint block, without a bootstrap', () => {
  const lines = formatAgentCheckpointBlock({
    activeTaskId: '335608b6-9edc-4fb2-80f3-4385aa072202',
    status: 'in_progress',
    nextSteps: ['Wire the boundary map into service.ts', 'Write the boundary tests'],
    openQuestions: ['Is the real-pane measurement operator-gated?'],
    touchedFiles: ['src/core/context-policy.ts'],
    updatedAt: '2026-08-05T10:00:00.000Z'
  }, { workspaceId: 'ws', agentId: 'agent-1', source: 'clear', displayName: 'cx-codorq-delta', activeTaskTitle: 'Reconcile context boundary' })

  const block = lines.join('\n')
  assert.match(block, /pre-clear — re-onboard from here/)
  assert.match(block, /Agent: cx-codorq-delta/)
  assert.match(block, /Active task: \[in_progress\] Reconcile context boundary \(id: 335608b6-9edc-4fb2-80f3-4385aa072202\)/)
  assert.match(block, /Use the full agent displayName\/callsign and task title/)
  assert.match(block, /Wire the boundary map into service\.ts/)
  assert.match(block, /Is the real-pane measurement operator-gated\?/)

  // The compact source keeps its own wording.
  const compactBlock = formatAgentCheckpointBlock({
    activeTaskId: 't1', nextSteps: ['x'], openQuestions: [], touchedFiles: [], updatedAt: 'now'
  }, { workspaceId: 'ws', agentId: 'agent-1', source: 'compact' }).join('\n')
  assert.match(compactBlock, /pre-compact — resume here/)
  assert.match(compactBlock, /task title unavailable \(id: t1\)/)
})

test('the clear directive orders the checkpoint before the clear and names the re-onboarding path', () => {
  const cycle = { id: '6f1f0c52-5a0c-4d5e-9d7e-1f6a3c2b9a10' }
  for (const directive of [
    formatClearDirective(52.4),
    formatClearDirective(52.4, 'claude', { ...cycle, driver: 'runtime' }),
    formatClearDirective(52.4, 'claude', { ...cycle, driver: 'operator' })
  ]) {
    const checkpointAt = directive.indexOf('capture_checkpoint')
    const clearAt = directive.search(/\/clear|[Cc]learing the pane|the clear\b/)
    assert.ok(checkpointAt > -1 && clearAt > checkpointAt, `checkpoint must be demanded before the clear: ${directive}`)
    assert.match(directive, /^codorq-clear: 52% — /)
    // "then c." names the re-onboarding check-in; the full path is in the Codorq skill (task 94088f41).
    assert.match(directive, /\/clear, then c\.$/)
    assert.doesNotMatch(directive, /then run \/clear/, 'the agent is never asked to run a client command')
  }
})

test('the Claude clear directive carries only the instructions, without rationale', () => {
  const directive = formatClearDirective(52.4)
  assert.match(directive, /^codorq-clear: 52% — capture_checkpoint \+ memory_post_status per Codorq skill\./)
  assert.match(directive, /No lifecycle cycle: await operator \/clear, then c\.$/)
  assert.doesNotMatch(directive, /durable in Codorq|costs no summary|stale skill bodies|whole part/)
  assert.ok(directive.length <= 200, `directive is ${directive.length} characters`)
})


test('OpenCode keeps the compact ladder at boundaries without changing policy guards or command allowlists', () => {
  const boundary = { atBoundary: true, reason: 'boundary_no_active_stage_with_handoff' }
  for (const pct of [45, 60, 79, 80, 89, 90, 99]) {
    const input = { pct, isLead: false, family: 'opencode', policy: POLICY, boundary, nowMs: NOW }
    assert.equal(evaluateContextPolicyDecision(input).action, pct < 80 ? 'none' : pct < 90 ? 'soft' : 'hard')
    assert.equal(evaluateContextPolicyDecision({ ...input, calibrated: false }).reason, 'uncalibrated_source')
    assert.equal(evaluateContextPolicyDecision({ ...input, policy: { ...POLICY, mode: 'disabled' } }).reason, 'policy_disabled')
  }
  assert.equal(evaluateContextPolicyDecision({ pct: 82, isLead: false, family: 'opencode', policy: POLICY, boundary, nowMs: NOW, lastDirectiveAtMs: NOW - 1000 }).reason, 'cooldown')
  assert.equal(resolveFamilyCompactCommand('opencode'), null, 'operator menu support alone does not authorize automatic command injection')
  assert.equal(resolveFamilyClearCommand('opencode'), null)
  const wall = { stalled: true, compactPhase: 'unknown' as const, hasAssignedWork: true, paneBusy: false, hasCompactCommand: true, hasClearCommand: true, atBoundary: true, cooldownMs: 1000, nowMs: NOW, family: 'opencode' }
  assert.equal(evaluateContextStallRecovery(wall).action, 'compact')
  assert.equal(evaluateContextStallRecovery({ ...wall, hasCompactCommand: false }).reason, 'no_compact_command')
  assert.equal(evaluateContextStallRecovery({ ...wall, paneBusy: true }).reason, 'pane_busy')
  assert.equal(evaluateContextStallRecovery({ ...wall, state: { phase: 'compact_sent', atMs: NOW - 1 } }).reason, 'cooldown')
})

test('pct orchestrator respects lead role OR workspace lock and OpenCode family at boundaries', async () => {
  for (const scope of [
    { family: 'claude', roles: ['lead'], leadAgentId: null },
    { family: 'claude', roles: ['dev'], leadAgentId: 'agent-1' },
    { family: 'opencode', roles: ['dev'], leadAgentId: null }
  ]) {
    for (const pct of [45, 80, 95]) {
      const actions: string[] = []
      const prompts: string[] = []
      await evaluateAndInjectContextPolicyAsync({
        now: () => NOW,
        getLastDirective: () => undefined,
        setLastDirective: () => {},
        getTaskBoundaryState: () => ({ atBoundary: true, reason: 'boundary_no_active_stage_with_handoff' }),
        injectCompactDirectiveAsync: async ({ prompt, action }) => { actions.push(action); prompts.push(prompt); return { ok: true } },
        recordCompactDirectiveEventAsync: async () => {}
      }, {
        workspace: { metadata: { contextPolicy: WORKSPACE_POLICY }, leadAgentId: scope.leadAgentId } as never,
        bindings: [binding({ contextUsage: { pct, calibrated: true } })],
        agents: [agent({ family: scope.family, roles: scope.roles })]
      })
      assert.deepEqual(actions, pct < 80 ? [] : [pct < 90 ? 'soft' : 'hard'], JSON.stringify({ scope, pct }))
      if (prompts.length) assert.match(prompts[0], /^codorq-compact:/)
    }
  }
})


test('hard-wall orchestrator compacts lead role or lead lock while OpenCode stays operator-driven', async () => {
  for (const scope of [
    { family: 'claude', roles: ['lead'], leadAgentId: null },
    { family: 'claude', roles: ['dev'], leadAgentId: 'agent-1' },
    { family: 'opencode', roles: ['dev'], leadAgentId: null }
  ]) {
    const driven: string[] = []
    await evaluateAndRecoverContextStallsAsync({
      now: () => NOW,
      getRecoveryState: () => undefined,
      setRecoveryState: () => {},
      clearRecoveryState: () => {},
      capturePaneText: () => STALLED_PANE,
      isPaneBusy: () => false,
      hasAssignedWork: () => true,
      getTaskBoundaryState: () => ({ atBoundary: true, reason: 'boundary_no_active_stage_with_handoff' }),
      authorizeClearAsync: async ({ agent, binding }) => ({ ok: true, agent, binding }),
      driveCompactCommandAsync: async ({ command }) => { driven.push(`compact:${command}`); return { ok: true } },
      driveClearCommandAsync: async ({ command }) => { driven.push(`clear:${command}`); return { ok: true } },
      sendResumeNudgeAsync: async () => ({ ok: true }),
      recordRecoveryEventAsync: async () => {}
    }, {
      workspace: { metadata: {}, leadAgentId: scope.leadAgentId } as never,
      bindings: [binding({ contextUsage: undefined })],
      agents: [agent({ family: scope.family, roles: scope.roles })]
    })
    assert.deepEqual(driven, scope.family === 'opencode' ? [] : ['compact:/compact'], JSON.stringify(scope))
  }
})
