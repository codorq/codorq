import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_CONTEXT_POLICY,
  evaluateContextPolicyDecision,
  evaluateAndInjectContextPolicyAsync,
  resolveFamilyCompactCommand,
  type ContextPolicy,
  type ContextPolicyDeps,
  type LastContextDirective
} from '../src/core/context-policy.js'
import type { TerminalBindingRecord } from '../src/core/service.js'
import type { AgentInstanceRecord } from '../src/core/agents-service.js'

const POLICY: ContextPolicy = { ...DEFAULT_CONTEXT_POLICY }
const NOW = 1_000_000_000_000
const RECENT = NOW - 60_000 // 1min ago -> inside the 20min cooldown

test('resolveFamilyCompactCommand: claude -> /compact, unknown families -> null (no unverified keystroke)', () => {
  assert.equal(resolveFamilyCompactCommand('claude'), '/compact')
  assert.equal(resolveFamilyCompactCommand('CLAUDE'), '/compact')
  assert.equal(resolveFamilyCompactCommand('antigravity'), null)
  assert.equal(resolveFamilyCompactCommand('codex'), null)
  assert.equal(resolveFamilyCompactCommand(undefined), null)
})

test('decision escalates ONLY after directive + inside cooldown + past hard + no pct drop + not already escalated', () => {
  const base = { isLead: false, policy: POLICY, nowMs: NOW }
  // Escalates: prior directive at 90%, still 92% (no drop), not escalated.
  const esc = evaluateContextPolicyDecision({ ...base, pct: 92, lastDirectiveAtMs: RECENT, lastDirectivePct: 90, lastDirectiveEscalated: false })
  assert.equal(esc.action, 'escalate')
  assert.equal(esc.reason, 'hard_no_drop_escalation')
  assert.equal(esc.threshold, 90)
})

test('decision does NOT escalate when pct dropped below the directive-time pct', () => {
  const d = evaluateContextPolicyDecision({ pct: 85, isLead: false, policy: POLICY, nowMs: NOW, lastDirectiveAtMs: RECENT, lastDirectivePct: 90, lastDirectiveEscalated: false })
  // 85 < hard 90 -> suppressed by cooldown, not escalated.
  assert.equal(d.action, 'none')
  assert.equal(d.reason, 'cooldown')
})

test('decision does NOT escalate when still past hard but already escalated once', () => {
  const d = evaluateContextPolicyDecision({ pct: 90, isLead: false, policy: POLICY, nowMs: NOW, lastDirectiveAtMs: RECENT, lastDirectivePct: 80, lastDirectiveEscalated: true })
  assert.equal(d.action, 'none')
  assert.equal(d.reason, 'cooldown')
})

test('decision does NOT escalate without a prior directive (no-drop is undetectable) -> normal hard', () => {
  const d = evaluateContextPolicyDecision({ pct: 90, isLead: false, policy: POLICY, nowMs: NOW })
  assert.equal(d.action, 'hard')
})

test('decision does NOT escalate when prior pct is unknown (cannot prove no-drop)', () => {
  const d = evaluateContextPolicyDecision({ pct: 90, isLead: false, policy: POLICY, nowMs: NOW, lastDirectiveAtMs: RECENT, lastDirectiveEscalated: false })
  assert.equal(d.action, 'none')
  assert.equal(d.reason, 'cooldown')
})

interface Captured {
  directive: Array<{ action: string }>
  command: Array<{ command: string }>
  events: Array<{ action: string; outcome: string }>
  setLast: Array<{ agentId: string; value: LastContextDirective }>
}

function makeDeps(
  captured: Captured,
  lastByAgent: Map<string, LastContextDirective>,
  injectResult: { ok: boolean; reason?: string } = { ok: true }
): ContextPolicyDeps {
  return {
    now: () => NOW,
    getLastDirective: (agentId) => lastByAgent.get(agentId),
    setLastDirective: (agentId, value) => { captured.setLast.push({ agentId, value }) },
    injectCompactDirectiveAsync: async ({ action, prompt }) => {
      // Anything that is not a codorq-* directive would be a driven keystroke.
      if (prompt.startsWith('codorq-')) captured.directive.push({ action })
      else captured.command.push({ command: prompt })
      return injectResult
    },
    recordCompactDirectiveEventAsync: async ({ action, outcome }) => { captured.events.push({ action, outcome }) }
  }
}

function makeBinding(pct: number): TerminalBindingRecord {
  return {
    id: 'b1', workspaceId: 'ws', agentId: 'a1', status: 'live',
    contextUsage: { pct, source: 'claude-transcript', measuredAt: 'x' },
    createdAt: 'x', updatedAt: 'x'
  } as unknown as TerminalBindingRecord
}

function makeAgent(family: string): AgentInstanceRecord {
  return { id: 'a1', family, status: 'active' } as unknown as AgentInstanceRecord
}

const workspace = { metadata: undefined, leadAgentId: undefined } as any

test('orchestrator: fresh hard crossing sends the text directive (not the command) and records the pct', async () => {
  const captured: Captured = { directive: [], command: [], events: [], setLast: [] }
  await evaluateAndInjectContextPolicyAsync(makeDeps(captured, new Map()), {
    workspace, bindings: [makeBinding(92)], agents: [makeAgent('claude')]
  })
  assert.deepEqual(captured.directive.map((d) => d.action), ['hard'])
  assert.equal(captured.command.length, 0, 'no direct command on the first crossing')
  // No lifecycle store in these deps, so the directive honestly goes out without a cycle.
  assert.deepEqual(captured.events, [{ action: 'hard', outcome: 'sent:no_cycle' }])
  assert.equal(captured.setLast.length, 1)
  assert.deepEqual(captured.setLast[0].value, { atMs: NOW, pct: 92, escalated: false })
})

// Task ecf52da7: the escalation used to paste /compact into a pane that never checkpointed. That is
// the unconsented, un-acknowledged keystroke the lifecycle contract forbids, for every family and
// in every mode, so an ignored hard directive now surfaces for the operator instead.
for (const family of ['claude', 'antigravity']) {
  for (const mode of ['advisory', 'automatic']) {
    test(`orchestrator: no-drop after a directive escalates to the operator, never a keystroke (${family}, ${mode})`, async () => {
      const captured: Captured = { directive: [], command: [], events: [], setLast: [] }
      const last = new Map<string, LastContextDirective>([['a1', { atMs: RECENT, pct: 90, escalated: false }]])
      await evaluateAndInjectContextPolicyAsync(makeDeps(captured, last), {
        workspace: { metadata: { contextPolicy: { mode } }, leadAgentId: undefined },
        bindings: [makeBinding(92)],
        agents: [makeAgent(family)]
      })
      assert.equal(captured.directive.length, 0, 'escalation must NOT re-send the text directive')
      assert.equal(captured.command.length, 0, 'escalation must never drive a command')
      assert.deepEqual(captured.events, [{ action: 'escalate', outcome: 'escalated:operator_attention' }])
      // Cooldown window preserved (original atMs), marked escalated so it fires at most once.
      assert.deepEqual(captured.setLast[0].value, { atMs: RECENT, pct: 92, escalated: true })
    })
  }
}
