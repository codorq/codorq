import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_CONTEXT_POLICY,
  FAMILY_CONTEXT_POLICY_PRESETS,
  contextRetentionCompactDeferralReason,
  evaluateContextPolicyDecision,
  evaluateTaskBoundaryState,
  resolveContextPolicy,
  resolveFamilyContextPolicy,
  validateContextPolicyInput,
  type ContextPolicy
} from '../src/core/context-policy.js'

// Task 47f62a17: Claude compacts at 50% while working or waiting, and clears at 50% only after
// real completion. The preset sits between the workspace default and an explicit family override.
const NOW = 1_000_000_000_000
const unfinished = { atBoundary: false, reason: 'unfinished_contributed_task' }
const incomplete = { atBoundary: false, reason: 'task_visibility_incomplete' }
const completed = { atBoundary: true, reason: 'boundary_no_active_stage_with_handoff' }

test('the Claude preset is 50 for compact, waiting compact and boundary clear; other families keep the workspace default', () => {
  assert.deepEqual(FAMILY_CONTEXT_POLICY_PRESETS, { claude: { softPct: 50, leadSoftPct: 50, waitingCompactPct: 50, boundaryClearPct: 50 } })
  assert.equal(DEFAULT_CONTEXT_POLICY.softPct, 60, 'the workspace default is unchanged')
  const fresh = resolveContextPolicy(undefined)
  const claude = resolveFamilyContextPolicy(fresh, 'claude')
  assert.deepEqual(
    [claude.softPct, claude.leadSoftPct, claude.waitingCompactPct, claude.boundaryClearPct, claude.hardPct],
    [50, 50, 50, 50, 90]
  )
  assert.equal(resolveFamilyContextPolicy(fresh, 'Claude ').softPct, 50, 'family names normalize as before')
  for (const family of ['codex', 'antigravity', 'opencode', 'unknown-client', null]) {
    const effective = resolveFamilyContextPolicy(fresh, family)
    assert.deepEqual(effective, { ...DEFAULT_CONTEXT_POLICY }, `${family} is not changed by the Claude preset`)
  }
})

test('explicit overrides stay authoritative, field by field, and an unset field returns to the preset', () => {
  const workspace = resolveContextPolicy({ contextPolicy: {
    softPct: 75, leadSoftPct: 75, waitingCompactPct: 80, boundaryClearPct: 45,
    families: { claude: { waitingCompactPct: 65 }, codex: { softPct: 75, leadSoftPct: 75, waitingCompactPct: 50 } }
  } })
  const claude = resolveFamilyContextPolicy(workspace, 'claude')
  assert.equal(claude.waitingCompactPct, 65, 'the explicit Claude override wins over the preset')
  assert.equal(claude.softPct, 50, 'fields the override leaves out come from the preset')
  const codex = resolveFamilyContextPolicy(workspace, 'codex')
  assert.deepEqual([codex.softPct, codex.leadSoftPct, codex.waitingCompactPct, codex.boundaryClearPct], [75, 75, 50, 45])

  const unset = validateContextPolicyInput({ families: { claude: { waitingCompactPct: null } } }, workspace)
  assert.equal(unset.ok, true)
  if (unset.ok) {
    assert.equal(unset.policy.families.claude, undefined, 'the stored override is removed, the preset is never written')
    assert.equal(resolveFamilyContextPolicy(unset.policy, 'claude').waitingCompactPct, 50)
  }
})

test('writes are validated against the effective preset, and an inverted stored override falls back to the preset', () => {
  const current = { ...DEFAULT_CONTEXT_POLICY, families: {} }
  const low = validateContextPolicyInput({ hardPct: 50, softPct: 40, leadSoftPct: 40 }, current)
  assert.equal(low.ok, false, 'Claude would run with hard 50 at or below its preset soft 50')
  if (!low.ok) assert.match(low.errors['families.claude.hardPct'] ?? '', /greater than softPct \(50\)/)
  const pinned = validateContextPolicyInput({ hardPct: 50, softPct: 40, leadSoftPct: 40, families: { claude: { softPct: 40, leadSoftPct: 40 } } }, current)
  assert.equal(pinned.ok, true, 'an explicit Claude override resolves it')

  const inverted = { ...DEFAULT_CONTEXT_POLICY, families: { claude: { softPct: 95 } } }
  assert.equal(resolveFamilyContextPolicy(inverted, 'claude').softPct, 50, 'an inverted override falls back to the preset layer')
})

test('waiting compact fires at 50 below a higher ordinary soft threshold; 49.99 retains; hard dominates', () => {
  const policy: ContextPolicy = { ...DEFAULT_CONTEXT_POLICY, softPct: 75, leadSoftPct: 75, waitingCompactPct: 50, hardPct: 90 }
  for (const boundary of [unfinished, incomplete]) {
    const retained = evaluateContextPolicyDecision({ pct: 49.99, isLead: false, policy, boundary, nowMs: NOW })
    assert.deepEqual([retained.action, retained.reason], ['none', 'unfinished_task_retention'])
    const at50 = evaluateContextPolicyDecision({ pct: 50, isLead: false, policy, boundary, nowMs: NOW })
    assert.deepEqual([at50.action, at50.threshold, at50.reason], ['soft', 50, 'waiting_compact_threshold'])
    const leadAt50 = evaluateContextPolicyDecision({ pct: 50, isLead: true, policy, boundary, nowMs: NOW })
    assert.deepEqual([leadAt50.action, leadAt50.reason], ['none', 'below_soft'], 'a waiting lead below leadSoftPct honors leadSoftPct')
    const leadAt75 = evaluateContextPolicyDecision({ pct: 75, isLead: true, policy, boundary, nowMs: NOW })
    assert.deepEqual([leadAt75.action, leadAt75.threshold, leadAt75.reason], ['soft', 75, 'soft_threshold'], 'a waiting lead compacts at leadSoftPct')
    const hard = evaluateContextPolicyDecision({ pct: 90, isLead: false, policy, boundary, nowMs: NOW })
    assert.deepEqual([hard.action, hard.threshold], ['hard', 90])
    for (const pct of [50, 70, 89.99, 99]) {
      assert.notEqual(evaluateContextPolicyDecision({ pct, isLead: false, policy, boundary, nowMs: NOW }).action, 'clear')
      assert.notEqual(evaluateContextPolicyDecision({ pct, isLead: true, policy, boundary, nowMs: NOW }).action, 'clear')
    }
  }
  // Without a waiting contribution the ordinary soft threshold still decides.
  assert.equal(evaluateContextPolicyDecision({ pct: 60, isLead: false, policy, nowMs: NOW }).reason, 'below_soft')
  // A ready cycle uses the same release point.
  assert.equal(contextRetentionCompactDeferralReason({ pct: 49.99, waitingCompactPct: 50, hardPct: 90, boundary: unfinished, taskVisibilityComplete: true }), 'unfinished_task_retention')
  assert.equal(contextRetentionCompactDeferralReason({ pct: 50, waitingCompactPct: 50, hardPct: 90, boundary: unfinished, taskVisibilityComplete: true }), null)
  assert.equal(contextRetentionCompactDeferralReason({ pct: 50, waitingCompactPct: 50, hardPct: 90, boundary: unfinished, taskVisibilityComplete: true, isLead: true, leadSoftPct: 75 }), 'unfinished_task_retention')
  assert.equal(contextRetentionCompactDeferralReason({ pct: 75, waitingCompactPct: 50, hardPct: 90, boundary: unfinished, taskVisibilityComplete: true, isLead: true, leadSoftPct: 75 }), null)
})

test('only a truly completed boundary can select clear at 50; idle, tested and waiting work never does', () => {
  const claude = resolveFamilyContextPolicy(resolveContextPolicy(undefined), 'claude')
  const at = (pct: number, boundary: { atBoundary: boolean; reason: string } | null) =>
    evaluateContextPolicyDecision({ pct, isLead: false, family: 'claude', policy: claude, boundary, nowMs: NOW })

  assert.deepEqual([at(50, completed).action, at(50, completed).threshold], ['clear', 50])
  assert.equal(at(49.99, completed).reason, 'below_clear_floor')

  const tested = evaluateTaskBoundaryState([{ id: 't', status: 'tested', metadata: { evidence: { commit: 'x' } } }] as never)
  const reviewWait = evaluateTaskBoundaryState([{ id: 'r', status: 'ready_for_review', metadata: { handoff: 'h' } }] as never)
  const idle = evaluateTaskBoundaryState([])
  for (const boundary of [tested, reviewWait, idle, null]) {
    assert.equal(boundary?.atBoundary ?? false, false)
    assert.equal(at(50, boundary).action, 'soft', `${boundary?.reason ?? 'unknown'} compacts at 50, never clears`)
  }

  assert.equal(at(50, completed).action, 'clear')
  assert.equal(evaluateContextPolicyDecision({ pct: 70, isLead: false, family: 'claude', policy: { ...claude, mode: 'disabled' }, boundary: completed, nowMs: NOW }).reason, 'policy_disabled')
  assert.equal(evaluateContextPolicyDecision({ pct: 70, isLead: false, family: 'claude', policy: claude, boundary: completed, nowMs: NOW, lastDirectiveAtMs: NOW - 60_000 }).reason, 'cooldown')
  assert.equal(evaluateContextPolicyDecision({ pct: 70, isLead: false, family: 'claude', policy: claude, boundary: unfinished, calibrated: false, nowMs: NOW }).reason, 'uncalibrated_source')
})
