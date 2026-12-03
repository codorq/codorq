import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_CONTEXT_POLICY,
  bindingIsEligibleForContextPolicy,
  evaluateAndInjectContextPolicyAsync,
  evaluateContextPolicyDecision,
  resolveContextPolicy,
  type ContextPolicy,
  type ContextPolicyAction,
  type LastContextDirective
} from '../src/core/context-policy.js'
import {
  resolveClaudeWindow,
  resolveClaudeWindowTokens,
  resolveMeasurementModel,
  sampleClaudeContextUsage
} from '../src/core/context-measurement.js'
import type { AgentInstanceRecord, TerminalBindingRecord } from '../src/core/service.js'

// Task b6245160: the operator reported that auto-compact "no longer happens", and that when it
// did happen it fired too early. Both halves are covered here — the raised thresholds (AC2) and
// the binding-liveness gate that was actually starving the path (AC1/AC3).

const POLICY: ContextPolicy = { ...DEFAULT_CONTEXT_POLICY }
const NOW = 1_700_000_000_000

test('AC2 (613efd11): the product defaults are 60 soft / 90 hard / 60 lead soft, 20 minute cooldown, advisory', () => {
  assert.equal(DEFAULT_CONTEXT_POLICY.mode, 'advisory')
  assert.equal(DEFAULT_CONTEXT_POLICY.softPct, 60)
  assert.equal(DEFAULT_CONTEXT_POLICY.hardPct, 90)
  assert.equal(DEFAULT_CONTEXT_POLICY.leadSoftPct, 60)
  assert.equal(DEFAULT_CONTEXT_POLICY.cooldownMinutes, 20)
  // AC2 floor: the soft thresholds must not sit below the OLD softPct of 55.
  assert.ok(DEFAULT_CONTEXT_POLICY.leadSoftPct > 55)
  assert.ok(DEFAULT_CONTEXT_POLICY.softPct > 55)
})

test('AC2: a worker fires soft at exactly 60 and hard at exactly 90; a lead fires soft at exactly 60', () => {
  const worker = (pct: number) => evaluateContextPolicyDecision({ pct, isLead: false, policy: POLICY, nowMs: NOW })
  const lead = (pct: number) => evaluateContextPolicyDecision({ pct, isLead: true, policy: POLICY, nowMs: NOW })

  assert.equal(worker(59.99).action, 'none')
  assert.equal(worker(60).action, 'soft')
  assert.equal(worker(60).threshold, 60)
  assert.equal(worker(89.99).action, 'soft')
  assert.equal(worker(90).action, 'hard')
  assert.equal(worker(90).threshold, 90)

  assert.equal(lead(59.99).action, 'none')
  assert.equal(lead(60).action, 'soft')
  assert.equal(lead(60).threshold, 60)
  assert.equal(lead(90).action, 'hard')
})

test('AC2: the old 45/55 firing points are silent, so the too-early behaviour stays gone', () => {
  for (const pct of [45, 50, 55, 59]) {
    const worker = evaluateContextPolicyDecision({ pct, isLead: false, policy: POLICY, nowMs: NOW })
    assert.equal(worker.action, 'none', `worker at ${pct}% must stay silent`)
    assert.equal(worker.reason, 'below_soft')
    assert.equal(
      evaluateContextPolicyDecision({ pct, isLead: true, policy: POLICY, nowMs: NOW }).action,
      'none',
      `lead at ${pct}% must stay silent`
    )
  }
})

test('613efd11: a disabled policy fires nothing at any usage, including the hard-threshold escalation', () => {
  const disabled: ContextPolicy = { ...DEFAULT_CONTEXT_POLICY, mode: 'disabled' }
  for (const pct of [60, 75, 90, 99]) {
    const worker = evaluateContextPolicyDecision({ pct, isLead: false, policy: disabled, nowMs: NOW })
    assert.equal(worker.action, 'none', `worker at ${pct}%`)
    assert.equal(worker.reason, 'policy_disabled')
    assert.equal(evaluateContextPolicyDecision({ pct, isLead: true, policy: disabled, nowMs: NOW }).action, 'none')
  }
  // Even the no-drop escalation inside the cooldown stays silent.
  const escalation = evaluateContextPolicyDecision({
    pct: 95, isLead: false, policy: disabled, nowMs: NOW,
    lastDirectiveAtMs: NOW - 60_000, lastDirectivePct: 94, lastDirectiveEscalated: false
  })
  assert.equal(escalation.action, 'none')
  assert.equal(escalation.reason, 'policy_disabled')
})

test('AC5: workspace.metadata.contextPolicy still overrides each default independently', () => {
  assert.deepEqual(
    resolveContextPolicy({ contextPolicy: { softPct: 65, hardPct: 75, leadSoftPct: 50, cooldownMinutes: 5 } }),
    { mode: 'advisory', hardWallRecovery: true, softPct: 65, hardPct: 75, leadSoftPct: 50, cooldownMinutes: 5, boundaryClearPct: 45, waitingCompactPct: 80, families: {} }
  )
  const partial = resolveContextPolicy({ contextPolicy: { hardPct: 95 } })
  assert.equal(partial.hardPct, 95)
  assert.equal(partial.softPct, 60, 'unspecified keys keep the new defaults')
  assert.equal(partial.mode, 'advisory', 'legacy metadata without a mode key keeps lifecycle handling on')
})

test('AC6: the 20 minute cooldown cannot swallow the hard threshold — escalation is cooldown-exempt', () => {
  // A directive was sent at soft and the agent kept burning context past hard within the
  // cooldown window. At 90% used there is no runway to wait 20 minutes, so the escalation gate
  // must fire inside the cooldown rather than being suppressed by it.
  const insideCooldown = evaluateContextPolicyDecision({
    pct: 93,
    isLead: false,
    policy: POLICY,
    lastDirectiveAtMs: NOW - 2 * 60_000,
    lastDirectivePct: 82,
    lastDirectiveEscalated: false,
    nowMs: NOW
  })
  assert.equal(insideCooldown.action, 'escalate')
  assert.equal(insideCooldown.reason, 'hard_no_drop_escalation')
  assert.equal(insideCooldown.threshold, 90)

  // Once the pct actually dropped, the cooldown does its job and nothing re-fires.
  const dropped = evaluateContextPolicyDecision({
    pct: 40,
    isLead: false,
    policy: POLICY,
    lastDirectiveAtMs: NOW - 2 * 60_000,
    lastDirectivePct: 92,
    lastDirectiveEscalated: false,
    nowMs: NOW
  })
  assert.equal(dropped.action, 'none')
  assert.equal(dropped.reason, 'below_soft')

  // Escalation happens at most once per directive cycle; the risk alert stays the lead's signal.
  const alreadyEscalated = evaluateContextPolicyDecision({
    pct: 93,
    isLead: false,
    policy: POLICY,
    lastDirectiveAtMs: NOW - 2 * 60_000,
    lastDirectivePct: 93,
    lastDirectiveEscalated: true,
    nowMs: NOW
  })
  assert.equal(alreadyEscalated.action, 'none')
  assert.equal(alreadyEscalated.reason, 'cooldown')
})

test('AC1: a binding whose heartbeat is older than the 10s live window is still eligible', () => {
  // TerminalBindingRecord.status is derived from heartbeat age (<=10s live, <=60s stale), while
  // the context paths run on the 120s idle-wake tick. Requiring 'live' meant a binding only
  // qualified if its heartbeat happened to land in the 10s before a tick — and a pane mid-turn
  // does not heartbeat at all, which is exactly the pane that needs compacting.
  const fresh = new Date(Date.now() - 5_000).toISOString()
  const quiet = new Date(Date.now() - 5 * 60_000).toISOString()
  assert.equal(bindingIsEligibleForContextPolicy({ status: 'live', lastHeartbeatAt: fresh }), true)
  assert.equal(bindingIsEligibleForContextPolicy({ status: 'stale', lastHeartbeatAt: fresh }), true)
  assert.equal(bindingIsEligibleForContextPolicy({ status: 'replaced', lastHeartbeatAt: fresh }), false)
  assert.equal(bindingIsEligibleForContextPolicy({ status: 'transport_dead', lastHeartbeatAt: fresh }), false)
  // Freshness is the path's own requirement now that the status no longer encodes it: a pane that
  // has not reported for minutes may already belong to someone else.
  assert.equal(bindingIsEligibleForContextPolicy({ status: 'stale', lastHeartbeatAt: quiet }), false)
  assert.equal(bindingIsEligibleForContextPolicy({ status: 'live', lastHeartbeatAt: quiet }), false)
  assert.equal(bindingIsEligibleForContextPolicy({ status: 'live', lastHeartbeatAt: undefined }), true)
})

function agent(id: string, overrides: Partial<AgentInstanceRecord> = {}): AgentInstanceRecord {
  return {
    id,
    workspaceId: 'ws',
    family: 'claude',
    roles: ['dev'],
    status: 'active',
    displayName: id,
    ...overrides
  } as AgentInstanceRecord
}

function binding(agentId: string, pct: number, status: TerminalBindingRecord['status']): TerminalBindingRecord {
  return {
    agentId,
    workspaceId: 'ws',
    status,
    contextUsage: { pct, source: 'claude-transcript', measuredAt: new Date(NOW).toISOString() }
  } as TerminalBindingRecord
}

function recordingDeps(lastDirectives: Map<string, LastContextDirective> = new Map()) {
  const directives: Array<{ agentId: string; action: ContextPolicyAction; pct: number }> = []
  const commands: Array<{ agentId: string; command: string }> = []
  const events: Array<{ agentId: string; action: ContextPolicyAction; outcome: string }> = []
  return {
    directives,
    commands,
    events,
    deps: {
      now: () => NOW,
      getLastDirective: (id: string) => lastDirectives.get(id),
      setLastDirective: (id: string, value: LastContextDirective) => void lastDirectives.set(id, value),
      injectCompactDirectiveAsync: async (input: { agent: AgentInstanceRecord; action: ContextPolicyAction; pct: number }) => {
        directives.push({ agentId: input.agent.id, action: input.action, pct: input.pct })
        return { ok: true }
      },
      injectCompactCommandAsync: async (input: { agent: AgentInstanceRecord; command: string }) => {
        commands.push({ agentId: input.agent.id, command: input.command })
        return { ok: true }
      },
      recordCompactDirectiveEventAsync: async (input: { agent: AgentInstanceRecord; action: ContextPolicyAction; outcome: string }) => {
        events.push({ agentId: input.agent.id, action: input.action, outcome: input.outcome })
      }
    }
  }
}

test('AC1/AC3: the tick now injects into a stale-heartbeat binding at the hard threshold', async () => {
  const { deps, directives, events } = recordingDeps()
  const stale = agent('cl-worker')
  await evaluateAndInjectContextPolicyAsync(deps as never, {
    workspace: { metadata: null, leadAgentId: null } as never,
    bindings: [binding(stale.id, 91.5, 'stale')],
    agents: [stale]
  })
  assert.deepEqual(directives.map((d) => [d.agentId, d.action]), [['cl-worker', 'hard']])
  assert.deepEqual(events.map((e) => e.outcome), ['sent:no_cycle'])
})

test('AC1: a replaced or transport-dead pane is never injected into', async () => {
  const { deps, directives, events } = recordingDeps()
  const gone = agent('cl-gone')
  const dead = agent('cl-dead')
  await evaluateAndInjectContextPolicyAsync(deps as never, {
    workspace: { metadata: null, leadAgentId: null } as never,
    bindings: [binding(gone.id, 95, 'replaced'), binding(dead.id, 95, 'transport_dead')],
    agents: [gone, dead]
  })
  assert.deepEqual(directives, [])
  assert.deepEqual(events, [])
})

test('AC4: window resolution for every model id currently in the fleet', () => {
  // Superseded by direct operator evidence (1b840e28): the earlier reading of the persisted
  // samples concluded "no evidence claude-opus-5 runs on 1M" precisely BECAUSE those samples
  // were the mis-measured ones — every row had been divided by 200k. Two live Opus 5 panes
  // then showed 139K/1M on their own status lines while the runtime called it 65%, which
  // confirms the identity and satisfies the allowlist's admission rule.
  assert.equal(resolveClaudeWindowTokens('claude-opus-5'), 1_000_000)
  // Unconfirmed identities still resolve to 200k for the pct arithmetic, but they are no
  // longer allowed to pass as knowledge — see the calibration assertions below.
  assert.equal(resolveClaudeWindowTokens('claude-fable-5'), 200_000)
  assert.equal(resolveClaudeWindowTokens('claude-sonnet-5'), 1_000_000)
  assert.equal(resolveClaudeWindowTokens('claude-haiku-4-5-20251001'), 200_000)
  // Several fleet rows carry no model at all (antigravity, and Claude panes registered without
  // one); 200k remains the divisor, but such a sample is reported uncalibrated.
  assert.equal(resolveClaudeWindowTokens(undefined), 200_000)
  assert.equal(resolveClaudeWindowTokens(null), 200_000)
  assert.equal(resolveClaudeWindowTokens(''), 200_000)

  // The confirmed 1M identity still resolves to 1M, in every string shape it arrives in.
  assert.equal(resolveClaudeWindowTokens('claude-opus-4-8'), 1_000_000)
  assert.equal(resolveClaudeWindowTokens('claude-opus-4-8-20260501'), 1_000_000)
  assert.equal(resolveClaudeWindowTokens('anthropic/claude-opus-4-8'), 1_000_000)

  // Two safety nets keep an unlisted 1M session from being mis-measured for long: a per-session
  // [1m] marker, and a used count that has already passed the 200k window.
  assert.equal(resolveClaudeWindowTokens('claude-opus-5[1m]'), 1_000_000)
  assert.equal(resolveClaudeWindowTokens('claude-fable-5[1m]'), 1_000_000)
  assert.equal(resolveClaudeWindowTokens('claude-sonnet-5', 240_000), 1_000_000)
  assert.equal(resolveClaudeWindowTokens('claude-sonnet-5', 180_000), 1_000_000)
})

// Defect 1b840e28. The allowlist has now failed three times in the same shape, so this pins all
// three together with the rule that is meant to stop the fourth: an identity the runtime does not
// know must report itself as uncalibrated instead of quietly borrowing the 200k divisor.
const FIXED_NOW_MS = Date.parse('2026-08-17T05:15:00.000Z')
function transcriptWithUsedTokens(used: number): string {
  return `${JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: used } } })}\n`
}
function sampleAt(used: number, model?: string | null) {
  return sampleClaudeContextUsage(
    { readFileText: () => transcriptWithUsedTokens(used), now: () => FIXED_NOW_MS },
    { transcriptPath: '/x/transcript.jsonl', model }
  )
}

test('1b840e28: the three historical mis-measurements all read correctly, and an unknown claude id reads uncalibrated', () => {
  // a06ab34e: bare Opus 4.8 at 158k read 79% against the 200k default; the true figure is 15.8%.
  const opus48 = sampleAt(158_000, 'claude-opus-4-8')
  assert.equal(opus48?.windowTokens, 1_000_000)
  assert.equal(opus48?.pct, 15.8)
  assert.equal(opus48?.calibrated, undefined)

  // 1b840e28: the two live panes. 130k is the pct the runtime acted on (65%), 139k is what
  // cl-codorq-beta's own status line showed. Both must now land at the status line's 13-14%.
  const opus5At130k = sampleAt(130_000, 'claude-opus-5')
  assert.equal(opus5At130k?.windowTokens, 1_000_000)
  assert.equal(opus5At130k?.pct, 13)
  const opus5At139k = sampleAt(139_000, 'claude-opus-5')
  assert.equal(opus5At139k?.pct, 13.9)
  assert.equal(opus5At139k?.calibrated, undefined)

  // 6a596d46: the bare hook model on a live 1M session that had already passed 200k used, which
  // produced a pct above 100. The usage inference still rescues it, for an unlisted identity too.
  const bare1m = sampleAt(569_575, 'claude-sonnet-5')
  assert.equal(bare1m?.windowTokens, 1_000_000)
  assert.equal(bare1m?.overWindow, undefined)
  assert.equal(bare1m?.pct, 56.96)

  // The fourth occurrence, pre-empted: a model this runtime has never heard of. It still carries
  // a pct so the number stays visible, but it is flagged, and the policy refuses to act on it.
  const unknown = sampleAt(139_000, 'claude-opus-6')
  assert.equal(unknown?.windowTokens, 200_000)
  assert.equal(unknown?.calibrated, false)
  // Same for a pane whose agent record carries no model at all — that is cl-codorq-epsilon today.
  assert.equal(sampleAt(139_000, undefined)?.calibrated, false)
})

test('1b840e28: known identities stay calibrated so the policy keeps working for the fleet', () => {
  // Operator confirmation 2026-08-17: every Claude Opus session in this deployment is 1M.
  assert.deepEqual(resolveClaudeWindow('claude-opus-5'), { windowTokens: 1_000_000, calibrated: true })
  assert.deepEqual(resolveClaudeWindow('claude-opus-4-8'), { windowTokens: 1_000_000, calibrated: true })
  assert.deepEqual(resolveClaudeWindow('claude-opus-4-7'), { windowTokens: 1_000_000, calibrated: true })
  assert.deepEqual(resolveClaudeWindow('claude-sonnet-4-6'), { windowTokens: 200_000, calibrated: true })
  assert.deepEqual(resolveClaudeWindow('claude-haiku-4-5-20251001'), { windowTokens: 200_000, calibrated: true })
  // A per-session marker is knowledge about that session, whatever the identity.
  assert.deepEqual(resolveClaudeWindow('claude-fable-5[1m]'), { windowTokens: 1_000_000, calibrated: true })
  // claude-fable-5 bare is the standing open question: observed carrying [1m], bare window
  // unconfirmed. An open question must read as unknown, not as 200k.
  assert.deepEqual(resolveClaudeWindow('claude-fable-5'), { windowTokens: 200_000, calibrated: false })
  assert.deepEqual(resolveClaudeWindow('claude-sonnet-5'), { windowTokens: 1_000_000, calibrated: true })
})

// AC3. The `[1m]` marker is never stripped; in the common case no model string reaches the
// measurement at all, and this is the decision that used to discard the one that did exist.
test('1b840e28: measure-context takes the agent record model when the hook supplies none', () => {
  // The live shape: Claude Code's post-response payload has no model field and CODORQ_MODEL is
  // unset, so the CLI is invoked without --model and only the agent record knows the identity.
  assert.equal(resolveMeasurementModel(undefined, 'claude-opus-5'), 'claude-opus-5')
  assert.equal(resolveMeasurementModel(undefined, 'claude-opus-5[1m]'), 'claude-opus-5[1m]')
  // Pre-fix behaviour: an unmarked record was rejected and the resolver got undefined.
  assert.notEqual(resolveMeasurementModel(undefined, 'claude-opus-5'), undefined)

  // A marked record still wins over a bare hook argument — the marker is per-session truth the
  // hook does not carry (defect 6a596d46).
  assert.equal(resolveMeasurementModel('claude-opus-5', 'claude-opus-5[1m]'), 'claude-opus-5[1m]')
  // A marked argument is authoritative and is never overwritten by the record.
  assert.equal(resolveMeasurementModel('claude-opus-5[1m]', 'claude-sonnet-4-6'), 'claude-opus-5[1m]')
  // An explicit hook model outranks an unmarked record; neither present stays undefined.
  assert.equal(resolveMeasurementModel('claude-sonnet-4-6', 'claude-opus-5'), 'claude-sonnet-4-6')
  assert.equal(resolveMeasurementModel(undefined, undefined), undefined)
  assert.equal(resolveMeasurementModel('', '   '), undefined)

  // End to end: the marker survives to the window resolver when the record advertises it.
  assert.equal(resolveClaudeWindowTokens(resolveMeasurementModel(undefined, 'claude-fable-5[1m]')), 1_000_000)
})

test('1b840e28: an uncalibrated sample from an unknown model never fires a directive, at any pct', () => {
  for (const pct of [65, 80, 90, 100]) {
    for (const isLead of [false, true]) {
      const decision = evaluateContextPolicyDecision({ pct, isLead, policy: POLICY, calibrated: false, nowMs: NOW })
      assert.equal(decision.action, 'none', `pct ${pct} isLead ${isLead} must not act`)
      assert.equal(decision.reason, 'uncalibrated_source')
    }
  }
  // Including the boundary-clear path, which fires at a much lower pct than compact does.
  const atBoundary = evaluateContextPolicyDecision({
    pct: 65,
    isLead: false,
    policy: POLICY,
    calibrated: false,
    boundary: { atBoundary: true, reason: 'boundary_no_active_stage_with_handoff' },
    nowMs: NOW
  })
  assert.equal(atBoundary.action, 'none')
  assert.equal(atBoundary.reason, 'uncalibrated_source')
})
