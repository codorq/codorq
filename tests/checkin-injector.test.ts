import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildCheckinInjectionPlan,
  DEFAULT_CHECKIN_INJECTION_OPTIONS,
  evaluateCheckinInjection,
  type CheckinInjectionBinding
} from '../src/terminal/checkin-injector.js'

const NOW = Date.parse('2026-05-29T06:00:00.000Z')

function liveBinding(agentId: string, overrides: Partial<CheckinInjectionBinding> = {}): CheckinInjectionBinding {
  return {
    agentId,
    status: 'live',
    tmuxSessionName: 'tns-codorq-ws-demo',
    tmuxWindowIndex: 0,
    tmuxPaneIndex: 1,
    lastHeartbeatAt: new Date(NOW - 5_000).toISOString(),
    ...overrides
  }
}

test('evaluateCheckinInjection returns ok target for a live binding with no recent activity', () => {
  const decision = evaluateCheckinInjection({
    agentId: 'a1',
    binding: liveBinding('a1'),
    lastTaskActivityAt: null,
    lastInjectionAt: null,
    now: NOW
  })
  assert.equal(decision.ok, true)
  if (decision.ok) {
    assert.equal(decision.target, 'tns-codorq-ws-demo:0.1')
    assert.equal(decision.tmuxSessionName, 'tns-codorq-ws-demo')
    assert.equal(decision.tmuxPaneIndex, 1)
    assert.equal(decision.heartbeatAgeMs, 5_000)
  }
})

test('evaluateCheckinInjection refuses missing binding with no_binding', () => {
  const decision = evaluateCheckinInjection({
    agentId: 'a1',
    binding: null,
    lastTaskActivityAt: null,
    lastInjectionAt: null,
    now: NOW
  })
  assert.equal(decision.ok, false)
  if (!decision.ok) assert.equal(decision.reason, 'no_binding')
})

test('evaluateCheckinInjection refuses non-live binding status', () => {
  const decision = evaluateCheckinInjection({
    agentId: 'a1',
    binding: liveBinding('a1', { status: 'stale' }),
    lastTaskActivityAt: null,
    lastInjectionAt: null,
    now: NOW
  })
  assert.equal(decision.ok, false)
  if (!decision.ok) assert.equal(decision.reason, 'binding_status_not_live')
})

test('evaluateCheckinInjection refuses binding missing pane coordinates', () => {
  const decision = evaluateCheckinInjection({
    agentId: 'a1',
    binding: liveBinding('a1', { tmuxPaneIndex: null }),
    lastTaskActivityAt: null,
    lastInjectionAt: null,
    now: NOW
  })
  assert.equal(decision.ok, false)
  if (!decision.ok) assert.equal(decision.reason, 'no_pane_binding')
})

test('evaluateCheckinInjection refuses stale heartbeat older than threshold', () => {
  const decision = evaluateCheckinInjection({
    agentId: 'a1',
    binding: liveBinding('a1', { lastHeartbeatAt: new Date(NOW - 4 * 60 * 1000).toISOString() }),
    lastTaskActivityAt: null,
    lastInjectionAt: null,
    now: NOW
  })
  assert.equal(decision.ok, false)
  if (!decision.ok) assert.equal(decision.reason, 'binding_stale')
})

test('evaluateCheckinInjection refuses when last injection is within rate-limit window', () => {
  const decision = evaluateCheckinInjection({
    agentId: 'a1',
    binding: liveBinding('a1'),
    lastTaskActivityAt: null,
    lastInjectionAt: new Date(NOW - 30_000).toISOString(),
    now: NOW
  })
  assert.equal(decision.ok, false)
  if (!decision.ok) assert.equal(decision.reason, 'rate_limited')
})

test('evaluateCheckinInjection refuses when agent had recent task activity', () => {
  const decision = evaluateCheckinInjection({
    agentId: 'a1',
    binding: liveBinding('a1'),
    lastTaskActivityAt: new Date(NOW - 5_000).toISOString(),
    lastInjectionAt: null,
    now: NOW
  })
  assert.equal(decision.ok, false)
  if (!decision.ok) assert.equal(decision.reason, 'recent_activity')
})

test('evaluateCheckinInjection accepts when last injection is older than rate-limit window', () => {
  const decision = evaluateCheckinInjection({
    agentId: 'a1',
    binding: liveBinding('a1'),
    lastTaskActivityAt: null,
    lastInjectionAt: new Date(NOW - DEFAULT_CHECKIN_INJECTION_OPTIONS.minInjectionIntervalMs - 1000).toISOString(),
    now: NOW
  })
  assert.equal(decision.ok, true)
})

test('evaluateCheckinInjection bypasses rate limit + recent activity when allowOverride=true', () => {
  const decision = evaluateCheckinInjection({
    agentId: 'a1',
    binding: liveBinding('a1'),
    lastTaskActivityAt: new Date(NOW - 5_000).toISOString(),
    lastInjectionAt: new Date(NOW - 5_000).toISOString(),
    now: NOW,
    options: { allowOverride: true }
  })
  assert.equal(decision.ok, true)
})

test('evaluateCheckinInjection still refuses stale binding even when allowOverride=true', () => {
  const decision = evaluateCheckinInjection({
    agentId: 'a1',
    binding: liveBinding('a1', { lastHeartbeatAt: new Date(NOW - 4 * 60 * 1000).toISOString() }),
    lastTaskActivityAt: null,
    lastInjectionAt: null,
    now: NOW,
    options: { allowOverride: true }
  })
  assert.equal(decision.ok, false)
  if (!decision.ok) assert.equal(decision.reason, 'binding_stale')
})

test('buildCheckinInjectionPlan aggregates ready/skipped counts and reason buckets', () => {
  const bindings = new Map<string, CheckinInjectionBinding>([
    ['ready-agent', liveBinding('ready-agent')],
    ['stale-agent', liveBinding('stale-agent', { status: 'stale' })],
    ['no-pane-agent', liveBinding('no-pane-agent', { tmuxPaneIndex: null })]
  ])
  const plan = buildCheckinInjectionPlan({
    agentIds: ['ready-agent', 'stale-agent', 'no-pane-agent', 'missing-agent'],
    bindingsByAgentId: bindings,
    lastTaskActivityByAgentId: new Map(),
    lastInjectionByAgentId: new Map(),
    now: NOW
  })
  assert.equal(plan.summary.totalRequested, 4)
  assert.equal(plan.summary.ready, 1)
  assert.equal(plan.summary.skipped, 3)
  assert.equal(plan.summary.skippedByReason.binding_status_not_live, 1)
  assert.equal(plan.summary.skippedByReason.no_pane_binding, 1)
  assert.equal(plan.summary.skippedByReason.no_binding, 1)
  assert.equal(plan.summary.skippedByReason.rate_limited, 0)
  assert.equal(plan.summary.skippedByReason.ambiguous_binding, 0)
})

test('buildCheckinInjectionPlan processes only the first occurrence of a duplicated requested agent id', () => {
  const plan = buildCheckinInjectionPlan({
    agentIds: ['dup-agent', 'dup-agent', 'dup-agent', 'clean-agent'],
    bindingsByAgentId: new Map<string, CheckinInjectionBinding>([
      ['dup-agent', liveBinding('dup-agent', { tmuxPaneIndex: 1 })],
      ['clean-agent', liveBinding('clean-agent', { tmuxPaneIndex: 2 })]
    ]),
    lastTaskActivityByAgentId: new Map(),
    lastInjectionByAgentId: new Map(),
    now: NOW
  })
  assert.equal(plan.summary.totalRequested, 4)
  assert.equal(plan.summary.ready, 2)
  assert.equal(plan.summary.skipped, 2)
  assert.equal(plan.summary.skippedByReason.duplicate_agent_request, 2)
  const dupDecisions = plan.decisions.filter(d => d.agentId === 'dup-agent')
  assert.equal(dupDecisions.length, 3)
  assert.equal(dupDecisions[0].ok, true)
  assert.equal(dupDecisions[1].ok, false)
  if (!dupDecisions[1].ok) {
    assert.equal(dupDecisions[1].reason, 'duplicate_agent_request')
    assert.match(dupDecisions[1].detail, /appeared 2 times/)
  }
  assert.equal(dupDecisions[2].ok, false)
  if (!dupDecisions[2].ok) {
    assert.equal(dupDecisions[2].reason, 'duplicate_agent_request')
    assert.match(dupDecisions[2].detail, /appeared 3 times/)
  }
})

test('buildCheckinInjectionPlan emits ambiguous_binding skip when agent is in ambiguousAgentDetails', () => {
  const plan = buildCheckinInjectionPlan({
    agentIds: ['dup-agent', 'clean-agent'],
    bindingsByAgentId: new Map<string, CheckinInjectionBinding>([
      ['clean-agent', liveBinding('clean-agent')]
    ]),
    lastTaskActivityByAgentId: new Map(),
    lastInjectionByAgentId: new Map(),
    ambiguousAgentDetails: new Map([
      ['dup-agent', 'Multiple terminal bindings recorded for agent dup-agent (2): tns-codorq-ws-demo:0.1[status=live], tns-codorq-ws-demo:0.2[status=live]. Refusing injection.']
    ]),
    now: NOW
  })
  assert.equal(plan.summary.totalRequested, 2)
  assert.equal(plan.summary.ready, 1)
  assert.equal(plan.summary.skipped, 1)
  assert.equal(plan.summary.skippedByReason.ambiguous_binding, 1)
  const dup = plan.decisions.find(d => d.agentId === 'dup-agent')
  if (!dup) throw new Error('expected ambiguous decision for dup-agent')
  assert.equal(dup.ok, false)
  if (!dup.ok) {
    assert.equal(dup.reason, 'ambiguous_binding')
    assert.match(dup.detail, /Multiple terminal bindings/)
  }
})
