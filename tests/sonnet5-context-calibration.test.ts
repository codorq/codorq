import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_CONTEXT_POLICY,
  deriveContextOverflowRiskChecks,
  evaluateContextPolicyDecision
} from '../src/core/context-policy.js'
import { resolveClaudeWindow, sampleClaudeContextUsage } from '../src/core/context-measurement.js'

// Task cbf0c7b6: claude-sonnet-5 was on neither window list on main, so its panes read
// uncalibrated and never received a directive. The operator confirmed its 1M window in 9aec6f4e;
// observed 239K-317K panes corroborate it.

const NOW = Date.parse('2026-09-24T10:00:00.000Z')
const policy = DEFAULT_CONTEXT_POLICY

function sampleAt(used: number, model?: string | null) {
  return sampleClaudeContextUsage(
    { readFileText: () => `${JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: used } } })}\n`, now: () => NOW },
    { transcriptPath: '/x/transcript.jsonl', model }
  )
}

function decide(used: number, model?: string | null) {
  const usage = sampleAt(used, model)
  return evaluateContextPolicyDecision({ pct: usage?.pct, calibrated: usage?.calibrated, isLead: false, policy, nowMs: NOW })
}

test('claude-sonnet-5 resolves calibrated against 1M below and above 200K', () => {
  assert.deepEqual(resolveClaudeWindow('claude-sonnet-5', 150_000), { windowTokens: 1_000_000, calibrated: true })
  assert.deepEqual(resolveClaudeWindow('claude-sonnet-5', 244_000), { windowTokens: 1_000_000, calibrated: true })
  assert.deepEqual(resolveClaudeWindow('claude-sonnet-5-20260901'), { windowTokens: 1_000_000, calibrated: true })
})

test('a bare-model claude-sonnet-5 sample above 200K is not clamped to 200K and gets no early directive', () => {
  const usage = sampleAt(244_000, 'claude-sonnet-5')
  assert.equal(usage?.windowTokens, 1_000_000)
  assert.equal(usage?.pct, 24.4)
  assert.equal(usage?.overWindow, undefined)
  assert.equal(usage?.calibrated, undefined)
  assert.equal(decide(160_000, 'claude-sonnet-5').action, 'none')
  assert.equal(decide(244_000, 'claude-sonnet-5').action, 'none')
})

test('a claude-sonnet-5 pane gets exactly the soft and hard directives at the 1M thresholds', () => {
  const softTokens = policy.softPct * 10_000
  const hardTokens = policy.hardPct * 10_000
  assert.equal(decide(softTokens - 10_000, 'claude-sonnet-5').action, 'none')
  assert.equal(decide(softTokens, 'claude-sonnet-5').action, 'soft')
  assert.equal(decide(hardTokens - 10_000, 'claude-sonnet-5').action, 'soft')
  assert.equal(decide(hardTokens, 'claude-sonnet-5').action, 'hard')
})

test('genuine 200k identities keep their window, including the >200K usage rescue', () => {
  assert.deepEqual(resolveClaudeWindow('claude-haiku-4-5', 150_000), { windowTokens: 200_000, calibrated: true })
  assert.deepEqual(resolveClaudeWindow('claude-sonnet-4-6', 150_000), { windowTokens: 200_000, calibrated: true })
  assert.deepEqual(resolveClaudeWindow('claude-sonnet-4-6', 300_000), { windowTokens: 1_000_000, calibrated: true })
})

test('an unknown or absent model stays uncalibrated, gets no directive, and is surfaced as unmanaged', () => {
  for (const model of ['claude-fable-5', undefined]) {
    assert.equal(sampleAt(150_000, model)?.calibrated, false)
    assert.equal(decide(190_000, model).action, 'none')
  }
  const checks = deriveContextOverflowRiskChecks({
    bindings: [
      { agentId: 'u-1', status: 'live', contextUsage: sampleAt(150_000, 'claude-fable-5') as never },
      { agentId: 'u-2', status: 'live', contextUsage: sampleAt(150_000, undefined) as never }
    ],
    agents: [
      { id: 'u-1', displayName: 'cl-unknown', model: 'claude-fable-5' },
      { id: 'u-2', displayName: 'cl-nomodel', model: undefined }
    ],
    policy
  })
  assert.deepEqual(checks.map((c) => c.kind), ['context_uncalibrated_coverage', 'context_uncalibrated_coverage'])
  assert.match(checks[0].title, /cl-unknown runs an unrecognised model/)
  assert.match(checks[1].title, /cl-nomodel has no recorded model/)
})
