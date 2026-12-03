import { readFileSync } from 'node:fs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_CONTEXT_POLICY,
  resolveContextPolicy,
  evaluateContextPolicyDecision,
  formatCompactDirective,
  deriveContextOverflowRiskChecks,
  type ContextPolicy
} from '../src/core/context-policy.js'

const POLICY: ContextPolicy = { ...DEFAULT_CONTEXT_POLICY }
const NOW = 1_000_000_000_000

test('resolveContextPolicy returns defaults for missing/invalid config and merges partial overrides', () => {
  const defaults = { mode: 'advisory', hardWallRecovery: true, softPct: 60, hardPct: 90, cooldownMinutes: 20, leadSoftPct: 60, boundaryClearPct: 45, waitingCompactPct: 80, families: {} }
  assert.deepEqual(resolveContextPolicy(undefined), defaults)
  assert.deepEqual(resolveContextPolicy({}), { ...DEFAULT_CONTEXT_POLICY, families: {} })
  assert.deepEqual(
    resolveContextPolicy({ contextPolicy: { softPct: 70, leadSoftPct: 40 } }),
    { ...defaults, softPct: 70, leadSoftPct: 40 }
  )
  // The pre-mode switch is an explicit operator choice and still reads as off.
  assert.equal(resolveContextPolicy({ contextPolicy: { enabled: false } }).mode, 'disabled')
  assert.equal(resolveContextPolicy({ contextPolicy: { enabled: true } }).mode, 'advisory')
  assert.equal(resolveContextPolicy({ contextPolicy: { enabled: false, mode: 'automatic' } }).mode, 'automatic', 'an explicit mode wins over the legacy flag')
  // An invalid value costs that field only, never a skewed policy.
  assert.deepEqual(resolveContextPolicy({ contextPolicy: { softPct: 999 } }), defaults)
  assert.deepEqual(resolveContextPolicy({ contextPolicy: 'nonsense' }), defaults)
})

test('a bare 1M Opus session mis-measured against the 200k window stays silent at its true pct (a06ab34e)', () => {
  // Same session, same 180k used tokens. Against the true 1M window it is nowhere near
  // the soft threshold; against the effective 200k window it reads 90% and fires a
  // directive — for a worker AND for a lead, whose soft threshold is lower still.
  const calibrated = evaluateContextPolicyDecision({ pct: 18, isLead: false, policy: POLICY, nowMs: NOW })
  assert.equal(calibrated.action, 'none')
  assert.equal(calibrated.reason, 'below_soft')
  assert.equal(evaluateContextPolicyDecision({ pct: 18, isLead: true, policy: POLICY, nowMs: NOW }).action, 'none')

  const miscalibrated = evaluateContextPolicyDecision({ pct: 90, isLead: false, policy: POLICY, nowMs: NOW })
  assert.equal(miscalibrated.action, 'hard', 'the mis-measured percentage is what used to fire')
})

test('an uncalibrated status-line percentage never decides, at any level (a06ab34e)', () => {
  // The status line reports against the client's effective auto-compact window, so its
  // percentage is not comparable with these thresholds and must not act on its own.
  for (const pct of [15.8, 60, 85, 96, 100]) {
    const d = evaluateContextPolicyDecision({ pct, isLead: false, policy: POLICY, calibrated: false, nowMs: NOW })
    assert.equal(d.action, 'none', `pct ${pct} must not act`)
    assert.equal(d.reason, 'uncalibrated_source')
    assert.equal(d.pct, pct, 'the reading is still reported, just not acted on')
  }
  // A lead is not a special case either.
  assert.equal(
    evaluateContextPolicyDecision({ pct: 96, isLead: true, policy: POLICY, calibrated: false, nowMs: NOW }).action,
    'none'
  )
  // Escalation cannot be reached from an uncalibrated reading either.
  const escalationAttempt = evaluateContextPolicyDecision({
    pct: 96, isLead: false, policy: POLICY, calibrated: false,
    lastDirectiveAtMs: NOW - 60_000, lastDirectivePct: 90, lastDirectiveEscalated: false, nowMs: NOW
  })
  assert.equal(escalationAttempt.action, 'none')

  // Calibrated samples are unaffected, whether the flag is absent or explicitly true.
  assert.equal(evaluateContextPolicyDecision({ pct: 92, isLead: false, policy: POLICY, nowMs: NOW }).action, 'hard')
  assert.equal(
    evaluateContextPolicyDecision({ pct: 92, isLead: false, policy: POLICY, calibrated: true, nowMs: NOW }).action,
    'hard'
  )
})

test('evaluateContextPolicyDecision: below soft is a no-op', () => {
  const d = evaluateContextPolicyDecision({ pct: 50, isLead: false, policy: POLICY, nowMs: NOW })
  assert.equal(d.action, 'none')
  assert.equal(d.reason, 'below_soft')
})

test('evaluateContextPolicyDecision: worker soft at/above softPct, lead uses its own leadSoftPct', () => {
  // The product defaults are 60/60 (613efd11); a workspace may still give the lead a lower soft
  // threshold, so the two are exercised with an explicit split policy.
  const split: ContextPolicy = { ...POLICY, softPct: 80, leadSoftPct: 70 }
  assert.equal(evaluateContextPolicyDecision({ pct: 80, isLead: false, policy: split, nowMs: NOW }).action, 'soft')
  // Worker at 75 does NOT fire; lead at 75 DOES (leadSoftPct 70).
  assert.equal(evaluateContextPolicyDecision({ pct: 75, isLead: false, policy: split, nowMs: NOW }).action, 'none')
  const lead = evaluateContextPolicyDecision({ pct: 75, isLead: true, policy: split, nowMs: NOW })
  assert.equal(lead.action, 'soft')
  assert.equal(lead.threshold, 70)
  assert.equal(evaluateContextPolicyDecision({ pct: 65, isLead: true, policy: split, nowMs: NOW }).action, 'none')
})

test('evaluateContextPolicyDecision: hard at/above hardPct', () => {
  const d = evaluateContextPolicyDecision({ pct: 90, isLead: false, policy: POLICY, nowMs: NOW })
  assert.equal(d.action, 'hard')
  assert.equal(d.threshold, 90)
})

test('evaluateContextPolicyDecision: cooldown suppresses re-fire, then expires', () => {
  const suppressed = evaluateContextPolicyDecision({
    pct: 92, isLead: false, policy: POLICY, nowMs: NOW, lastDirectiveAtMs: NOW - 5 * 60_000 // 5min < 20min
  })
  assert.equal(suppressed.action, 'none')
  assert.equal(suppressed.reason, 'cooldown')

  const expired = evaluateContextPolicyDecision({
    pct: 92, isLead: false, policy: POLICY, nowMs: NOW, lastDirectiveAtMs: NOW - 21 * 60_000 // 21min > 20min
  })
  assert.equal(expired.action, 'hard')
})

test('evaluateContextPolicyDecision: no pct is a no-op', () => {
  assert.equal(evaluateContextPolicyDecision({ pct: null, isLead: false, policy: POLICY, nowMs: NOW }).reason, 'no_context_usage')
  assert.equal(evaluateContextPolicyDecision({ pct: undefined, isLead: true, policy: POLICY, nowMs: NOW }).action, 'none')
})

test('formatCompactDirective renders the agent-mediated checkpoint line with rounded NN%', () => {
  const cycleId = '6f1f0c52-5a0c-4d5e-9d7e-1f6a3c2b9a10'
  for (const directive of [formatCompactDirective(56.9), formatCompactDirective(56.9, { id: cycleId, driver: 'runtime' })]) {
    assert.match(directive, /^codorq-compact: 57% — capture_checkpoint /)
    assert.ok(directive.includes('per Codorq skill'))
    // An agent cannot call a client slash command, so it is never asked to (task ad0d02b8).
    assert.doesNotMatch(directive, /then run \/compact/)
  }
  // The directive fits three rows of a 74-column Claude composer (task 94088f41), so the fields that
  // make the checkpoint re-injectable and its per-agent verification live in the skill it names
  // (task 7d7a55e6).
  const skill = readFileSync(new URL('../templates/skills/codorq-worker/SKILL.md', import.meta.url), 'utf8')
  for (const fragment of ['activeTaskId', 'memory_post_status', 'perAgentCheckpoint', 'contextLifecycleCycleId', 'contextLifecycleAction']) {
    assert.ok(skill.includes(fragment), `the worker skill names ${fragment}`)
  }
})

test('a directive with a cycle names it for the acknowledgement and says who runs the command', () => {
  const cycleId = '6f1f0c52-5a0c-4d5e-9d7e-1f6a3c2b9a10'
  const runtime = formatCompactDirective(92, { id: cycleId, driver: 'runtime' })
  assert.ok(runtime.includes(`contextLifecycleCycleId ${cycleId}, contextLifecycleAction compact`))
  assert.match(runtime, /Await runtime reset\.$/)
  const operator = formatCompactDirective(92, { id: cycleId, driver: 'operator' })
  assert.match(operator, /Await operator reset\.$/)
  assert.doesNotMatch(operator, /runtime/)
})

test('a directive without a cycle neither orders an acknowledgement nor promises execution (0c175ed7)', () => {
  const directive = formatCompactDirective(92)
  assert.doesNotMatch(directive, /contextLifecycleCycleId|context_lifecycle|acknowledge/)
  assert.doesNotMatch(directive, /runtime[^.]*runs \/compact/)
  assert.match(directive, /No lifecycle cycle: await operator reset/)
})

test('deriveContextOverflowRiskChecks flags only live bindings at/above the hard threshold', () => {
  const agents = [
    { id: 'a1', displayName: 'cl-alpha' },
    { id: 'a2', displayName: 'cl-beta' },
    { id: 'a3', displayName: 'cl-gamma' }
  ]
  const bindings = [
    { agentId: 'a1', status: 'live' as const, contextUsage: { pct: 92, source: 'claude-transcript' as const, measuredAt: 'x' } },
    { agentId: 'a2', status: 'live' as const, contextUsage: { pct: 85, source: 'claude-transcript' as const, measuredAt: 'x' } },
    { agentId: 'a3', status: 'stale' as const, contextUsage: { pct: 95, source: 'claude-transcript' as const, measuredAt: 'x' } }
  ]
  const checks = deriveContextOverflowRiskChecks({ bindings, agents, policy: POLICY })
  assert.equal(checks.length, 1)
  assert.equal(checks[0].kind, 'context_overflow_risk')
  assert.equal(checks[0].severity, 'high')
  assert.equal(checks[0].id, 'context_overflow_risk:a1')
  assert.match(checks[0].title, /cl-alpha at 92%/)
})

test('deriveContextOverflowRiskChecks raises no OVERFLOW alert for an uncalibrated reading, but no longer stays silent (a06ab34e, then 724e5af3)', () => {
  // 92% off a status line can be a 184k/1M session at its true 18.4%. The directive is
  // suppressed, so an alert saying one "is being issued" would be false twice over. That part
  // is unchanged and is what a06ab34e decided.
  //
  // Updated deliberately for task 724e5af3, not incidentally: the original assertion also
  // pinned SILENCE, and silence turned out to be its own defect — a pane on an unrecognised
  // model got no directive and no advisory, so it could fill its window with nobody knowing.
  // The uncalibrated reading now raises a DIFFERENT condition instead, which is why the
  // overflow ids below are still exactly a2 and a3.
  const agents = [
    { id: 'a1', displayName: 'cl-alpha', model: 'claude-sonnet-5' },
    { id: 'a2', displayName: 'cl-beta', model: 'claude-opus-5' },
    { id: 'a3', displayName: 'cl-gamma', model: 'claude-opus-5' }
  ]
  const bindings = [
    { agentId: 'a1', status: 'live' as const, contextUsage: { pct: 92, calibrated: false, source: 'status-line' as const, measuredAt: 'x' } },
    { agentId: 'a2', status: 'live' as const, contextUsage: { pct: 92, calibrated: true, source: 'claude-transcript' as const, measuredAt: 'x' } },
    { agentId: 'a3', status: 'live' as const, contextUsage: { pct: 92, source: 'claude-transcript' as const, measuredAt: 'x' } }
  ]
  const checks = deriveContextOverflowRiskChecks({ bindings, agents, policy: POLICY })
  assert.deepEqual(
    checks.filter((c) => c.kind === 'context_overflow_risk').map((c) => c.id),
    ['context_overflow_risk:a2', 'context_overflow_risk:a3'],
    'calibrated readings still alert whether the flag is explicit or absent; the uncalibrated one never raises an overflow'
  )
  assert.deepEqual(
    checks.filter((c) => c.kind === 'context_uncalibrated_coverage').map((c) => c.id),
    ['context_uncalibrated_coverage:a1'],
    'the uncalibrated pane is now visible as an unmanaged-coverage advisory instead of vanishing'
  )
})

test('lead honors leadSoftPct in waiting states while non-lead worker honors waitingCompactPct', () => {
  const policy: ContextPolicy = {
    ...DEFAULT_CONTEXT_POLICY,
    softPct: 60,
    leadSoftPct: 60,
    boundaryClearPct: 40,
    waitingCompactPct: 40,
    hardPct: 90
  }
  const waitingBoundary = { atBoundary: false, reason: 'unfinished_contributed_task' as const }
  const incompleteBoundary = { atBoundary: false, reason: 'task_visibility_incomplete' as const }
  const completedBoundary = { atBoundary: true, reason: 'boundary_no_active_stage_with_handoff' as const }

  for (const boundary of [waitingBoundary, incompleteBoundary]) {
    // 1. Lead: below leadSoftPct (60), no ordinary compact fires in waiting states
    for (const pct of [39.9, 40, 50, 59.9]) {
      const leadBelow = evaluateContextPolicyDecision({ pct, isLead: true, policy, boundary, nowMs: NOW })
      assert.equal(leadBelow.action, 'none', `lead at ${pct}% in waiting state must not compact below leadSoftPct (60)`)
      assert.equal(leadBelow.reason, 'below_soft')
    }

    // Lead: at or above leadSoftPct (60), soft compact fires at leadSoftPct (60)
    for (const pct of [60, 75, 89.9]) {
      const leadAtOrAbove = evaluateContextPolicyDecision({ pct, isLead: true, policy, boundary, nowMs: NOW })
      assert.equal(leadAtOrAbove.action, 'soft')
      assert.equal(leadAtOrAbove.threshold, 60)
      assert.equal(leadAtOrAbove.reason, 'soft_threshold')
    }

    // Lead never clears in waiting states
    for (const pct of [40, 60, 80, 95]) {
      assert.notEqual(evaluateContextPolicyDecision({ pct, isLead: true, policy, boundary, nowMs: NOW }).action, 'clear')
    }

    // Lead hardwall dominates at or above hardPct (90)
    const leadHard = evaluateContextPolicyDecision({ pct: 90, isLead: true, policy, boundary, nowMs: NOW })
    assert.deepEqual([leadHard.action, leadHard.threshold, leadHard.reason], ['hard', 90, 'hard_threshold'])

    // 2. Non-lead worker: below waitingCompactPct (40), retains context
    const workerBelow = evaluateContextPolicyDecision({ pct: 39.9, isLead: false, policy, boundary, nowMs: NOW })
    assert.deepEqual([workerBelow.action, workerBelow.reason], ['none', 'unfinished_task_retention'])

    // Non-lead worker: at or above waitingCompactPct (40), compacts at waitingCompactPct
    for (const pct of [40, 50, 59.9]) {
      const workerWaiting = evaluateContextPolicyDecision({ pct, isLead: false, policy, boundary, nowMs: NOW })
      assert.deepEqual([workerWaiting.action, workerWaiting.threshold, workerWaiting.reason], ['soft', 40, 'waiting_compact_threshold'])
    }

    // Non-lead worker never clears while waiting
    for (const pct of [40, 60, 80, 95]) {
      assert.notEqual(evaluateContextPolicyDecision({ pct, isLead: false, policy, boundary, nowMs: NOW }).action, 'clear')
    }

    // Non-lead worker hardwall dominates at or above hardPct (90)
    const workerHard = evaluateContextPolicyDecision({ pct: 90, isLead: false, policy, boundary, nowMs: NOW })
    assert.deepEqual([workerHard.action, workerHard.threshold, workerHard.reason], ['hard', 90, 'hard_threshold'])
  }

  // 3. Completed boundary: non-lead clears at boundaryClearPct (40), lead still does not clear
  const workerClear = evaluateContextPolicyDecision({ pct: 40, isLead: false, family: 'antigravity', policy, boundary: completedBoundary, nowMs: NOW })
  assert.deepEqual([workerClear.action, workerClear.threshold, workerClear.reason], ['clear', 40, 'boundary_clear_threshold'])

  const leadCompleted = evaluateContextPolicyDecision({ pct: 40, isLead: true, policy, boundary: completedBoundary, nowMs: NOW })
  assert.equal(leadCompleted.action, 'none')
  assert.equal(leadCompleted.reason, 'below_soft')
})
