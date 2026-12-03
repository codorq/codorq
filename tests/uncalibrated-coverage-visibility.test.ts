import test from 'node:test'
import assert from 'node:assert/strict'
import {
  deriveContextOverflowRiskChecks,
  evaluateContextPolicyDecision,
  DEFAULT_CONTEXT_POLICY
} from '../src/core/context-policy.js'
import { resolveClaudeWindow } from '../src/core/context-measurement.js'

const policy = DEFAULT_CONTEXT_POLICY

function binding(agentId: string, contextUsage: Record<string, unknown> | undefined) {
  return { agentId, status: 'live' as const, contextUsage: contextUsage as never }
}

test('AC1: an uncalibrated sample becomes a visible advisory naming pane, agent and model', () => {
  const checks = deriveContextOverflowRiskChecks({
    bindings: [binding('ag-1', { usedTokens: 500_000, windowTokens: 200_000, pct: 250, calibrated: false })],
    agents: [{ id: 'ag-1', displayName: 'ag-codorq-alpha', model: 'gemini-3-pro' }],
    policy
  })
  assert.equal(checks.length, 1, 'the silent skip must now produce an advisory')
  assert.equal(checks[0].kind, 'context_uncalibrated_coverage')
  assert.match(checks[0].detail, /ag-codorq-alpha/)
  assert.match(checks[0].detail, /ag-1/)
  assert.match(checks[0].detail, /gemini-3-pro/, 'the unrecognised model id must be named')
})

test('AC1: an agent with no recorded model still produces an advisory rather than silence', () => {
  const checks = deriveContextOverflowRiskChecks({
    bindings: [binding('a-2', { usedTokens: 10, windowTokens: 200_000, pct: 1, calibrated: false })],
    agents: [{ id: 'a-2', displayName: 'cl-beta', model: undefined }],
    policy
  })
  assert.equal(checks.length, 1)
  assert.match(checks[0].detail, /none recorded/)
  assert.match(checks[0].title, /no recorded model/, 'the title must not claim an unrecognised model when none is recorded')
})

// AC2: the two conditions must be tellable apart. A pane that is unmanaged is not a pane that is
// about to overflow, and the lead has to act differently on each.
test('AC2: the advisory is distinct from context_overflow_risk in kind, id and severity', () => {
  const uncalibrated = deriveContextOverflowRiskChecks({
    bindings: [binding('a-3', { usedTokens: 1, windowTokens: 200_000, pct: 99, calibrated: false })],
    agents: [{ id: 'a-3', displayName: 'x', model: 'claude-fable-5' }],
    policy
  })[0]
  const overflow = deriveContextOverflowRiskChecks({
    bindings: [binding('a-4', { usedTokens: 190_000, windowTokens: 200_000, pct: 95 })],
    agents: [{ id: 'a-4', displayName: 'y', model: 'claude-haiku-4-5' }],
    policy
  })[0]

  assert.equal(uncalibrated.kind, 'context_uncalibrated_coverage')
  assert.equal(overflow.kind, 'context_overflow_risk')
  assert.notEqual(uncalibrated.id.split(':')[0], overflow.id.split(':')[0])
  assert.equal(overflow.severity, 'high')
  assert.equal(uncalibrated.severity, 'medium', 'an absence of coverage must not outrank a live overflow')
  // The advisory must not cite a percentage: pct is the untrustworthy quantity here, and quoting
  // it is what made the old alert a false alarm (finding 7e9e92b3).
  assert.ok(!/\b99\s*%/.test(uncalibrated.detail), 'the advisory must not quote the uncalibrated pct')
})

test('AC2: a calibrated sample below the hard threshold still yields no check at all', () => {
  const checks = deriveContextOverflowRiskChecks({
    bindings: [binding('a-5', { usedTokens: 10_000, windowTokens: 1_000_000, pct: 1 })],
    agents: [{ id: 'a-5', displayName: 'z', model: 'claude-opus-5' }],
    policy
  })
  assert.equal(checks.length, 0)
})

// AC3: visibility must not become action. The whole point of calibrated:false is that the number
// is not trusted, so making the gap visible must not start acting on it.
test('AC3: an uncalibrated sample still produces action none from the policy', () => {
  for (const pct of [50, 80, 95, 250]) {
    const decision = evaluateContextPolicyDecision({
      pct,
      calibrated: false,
      isLead: false,
      policy,
      lastDirective: undefined,
      nowMs: Date.now()
    } as never)
    assert.equal(decision.action, 'none', `pct ${pct} must not act`)
    assert.equal(decision.reason, 'uncalibrated_source')
  }
})

// AC4: enumerate the exposed set from the SOURCE lists, not from handoff prose. The finding that
// prompted this task recorded that the set is wider than 1b840e28's handoff claimed.
test('AC4: the exposed set enumerated from the window lists, not restated from prose', () => {
  // Managed: on one of the two lists, so a concrete window and calibrated:true.
  for (const model of [
    'claude-opus-4-7', 'claude-opus-4-8', 'claude-opus-5', 'claude-sonnet-5',
    'claude-sonnet-4-6', 'claude-haiku-4-5', 'claude-haiku-4-6'
  ]) {
    const resolved = resolveClaudeWindow(model, 1000)
    assert.equal(resolved.calibrated, true, `${model} is on a window list and must be calibrated`)
  }

  // Exposed: on neither list. claude-fable-5 is a live fleet model without confirmed bare window.
  for (const model of ['claude-fable-5', 'gemini-3-pro', 'antigravity-default', 'claude-opus-6']) {
    const resolved = resolveClaudeWindow(model, 1000)
    assert.equal(resolved.calibrated, false, `${model} is on neither list and must read as uncalibrated`)
  }

  // The marker still wins for any of them: a session advertising [1m] is calibrated regardless of
  // whether its bare identity is known. That is why claude-fable-5 can be observed carrying [1m]
  // while its BARE window stays an open question.
  assert.equal(resolveClaudeWindow('claude-fable-5[1m]', 1000).calibrated, true)
  assert.equal(resolveClaudeWindow('claude-fable-5[1m]', 1000).windowTokens, 1_000_000)
})
