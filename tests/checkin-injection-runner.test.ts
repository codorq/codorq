import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createInMemoryLastInjectionStore,
  getLatestTaskActivityAtForAgent,
  runCheckinInjection,
  type CheckinInjectionEvent,
  type CheckinInjectionRunDeps
} from '../src/terminal/checkin-injection-runner.js'
import type { CheckinInjectionBinding } from '../src/terminal/checkin-injector.js'

const NOW = Date.parse('2026-05-29T06:30:00.000Z')

function makeDeps(overrides: Partial<CheckinInjectionRunDeps> = {}): {
  deps: CheckinInjectionRunDeps
  sentKeys: Array<{ target: string; input: string; enter: boolean }>
  events: CheckinInjectionEvent[]
} {
  const sentKeys: Array<{ target: string; input: string; enter: boolean }> = []
  const events: CheckinInjectionEvent[] = []
  const deps: CheckinInjectionRunDeps = {
    listBindings: async () => [],
    getLastTaskActivityAt: async () => null,
    sendKeys: async (target, input, enter) => {
      sentKeys.push({ target, input, enter })
    },
    recordEvent: async (event) => {
      events.push(event)
    },
    lastInjectionStore: createInMemoryLastInjectionStore(),
    now: () => NOW,
    ...overrides
  }
  return { deps, sentKeys, events }
}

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

test('runCheckinInjection sends keys to ready panes and records events', async () => {
  const { deps, sentKeys, events } = makeDeps({
    listBindings: async () => [
      liveBinding('ready-1', { tmuxPaneIndex: 1 }),
      liveBinding('ready-2', { tmuxPaneIndex: 2 })
    ]
  })
  const result = await runCheckinInjection(
    { workspaceId: 'ws-1', agentIds: ['ready-1', 'ready-2'], prompt: 'c', dryRun: false },
    deps
  )

  assert.equal(result.injectedCount, 2)
  assert.equal(result.errorCount, 0)
  assert.equal(result.plan.summary.ready, 2)
  assert.deepEqual(sentKeys, [
    { target: 'tns-codorq-ws-demo:0.1', input: 'c', enter: true },
    { target: 'tns-codorq-ws-demo:0.2', input: 'c', enter: true }
  ])
  assert.equal(events.length, 2)
  for (const event of events) {
    assert.equal(event.workspaceId, 'ws-1')
    assert.equal(event.prompt, 'c')
    assert.equal(event.dryRun, false)
    assert.equal(event.decision.ok, true)
  }
})

test('runCheckinInjection dry-run does not call sendKeys but still records events', async () => {
  const { deps, sentKeys, events } = makeDeps({
    listBindings: async () => [liveBinding('a1')]
  })
  const result = await runCheckinInjection(
    { workspaceId: 'ws-1', agentIds: ['a1'], prompt: 'c', dryRun: true },
    deps
  )

  assert.equal(result.injectedCount, 0)
  assert.equal(result.plan.summary.ready, 1)
  assert.deepEqual(sentKeys, [])
  assert.equal(events.length, 1)
  assert.equal(events[0].dryRun, true)
})

test('runCheckinInjection refuses missing bindings and records skip event with reason', async () => {
  const { deps, sentKeys, events } = makeDeps({
    listBindings: async () => []
  })
  const result = await runCheckinInjection(
    { workspaceId: 'ws-1', agentIds: ['ghost'], prompt: 'c', dryRun: false },
    deps
  )

  assert.equal(result.injectedCount, 0)
  assert.equal(result.plan.summary.skipped, 1)
  assert.deepEqual(sentKeys, [])
  assert.equal(events.length, 1)
  assert.equal(events[0].decision.ok, false)
  if (!events[0].decision.ok) assert.equal(events[0].decision.reason, 'no_binding')
})

test('runCheckinInjection skips agents with recent task activity', async () => {
  const { deps, sentKeys, events } = makeDeps({
    listBindings: async () => [liveBinding('busy')],
    getLastTaskActivityAt: async () => new Date(NOW - 5_000).toISOString()
  })
  const result = await runCheckinInjection(
    { workspaceId: 'ws-1', agentIds: ['busy'], prompt: 'c', dryRun: false },
    deps
  )

  assert.equal(result.injectedCount, 0)
  assert.equal(sentKeys.length, 0)
  assert.equal(events[0].decision.ok, false)
  if (!events[0].decision.ok) assert.equal(events[0].decision.reason, 'recent_activity')
})

test('getLatestTaskActivityAtForAgent uses assigned task execution activity and ignores other agents', () => {
  const latest = getLatestTaskActivityAtForAgent([
    {
      status: 'in_progress',
      updatedAt: '2026-05-29T06:22:00.000Z',
      metadata: {
        assignedAgentId: 'agent-1',
        execution: {
          firstWorkEvidenceAt: '2026-05-29T06:23:00.000Z',
          lastActivityAt: '2026-05-29T06:27:00.000Z'
        }
      }
    },
    {
      status: 'in_progress',
      updatedAt: '2026-05-29T06:29:00.000Z',
      metadata: {
        assignedAgentId: 'agent-2',
        execution: {
          lastActivityAt: '2026-05-29T06:29:30.000Z'
        }
      }
    },
    {
      status: 'done',
      updatedAt: '2026-05-29T06:30:00.000Z',
      metadata: {
        assignedAgentId: 'agent-1',
        execution: {
          lastActivityAt: '2026-05-29T06:30:00.000Z'
        }
      }
    }
  ], 'agent-1')

  assert.equal(latest, '2026-05-29T06:27:00.000Z')
})

test('getLatestTaskActivityAtForAgent also accepts routing-assigned tasks', () => {
  const latest = getLatestTaskActivityAtForAgent([
    {
      status: 'ready',
      updatedAt: '2026-05-29T06:21:00.000Z',
      metadata: {
        routing: { assignedAgentId: 'agent-1' }
      }
    },
    {
      status: 'ready',
      updatedAt: '2026-05-29T06:23:00.000Z',
      metadata: {
        routing: { assignedAgentId: 'agent-2' }
      }
    }
  ], 'agent-1')

  assert.equal(latest, '2026-05-29T06:21:00.000Z')
})

test('getLatestTaskActivityAtForAgent falls back to assigned non-terminal task updatedAt', () => {
  const latest = getLatestTaskActivityAtForAgent([
    {
      status: 'ready',
      updatedAt: '2026-05-29T06:20:00.000Z',
      metadata: { assignedAgentId: 'agent-1' }
    },
    {
      status: 'changes_required',
      updatedAt: '2026-05-29T06:25:00.000Z',
      metadata: { assignedAgentId: 'agent-1', execution: { lastActivityAt: 'not-a-date' } }
    }
  ], 'agent-1')

  assert.equal(latest, '2026-05-29T06:25:00.000Z')
})

test('runCheckinInjection rate-limits a second injection within the interval', async () => {
  const { deps, sentKeys, events } = makeDeps({
    listBindings: async () => [liveBinding('a1')]
  })
  const first = await runCheckinInjection(
    { workspaceId: 'ws-1', agentIds: ['a1'], prompt: 'c', dryRun: false },
    deps
  )
  assert.equal(first.injectedCount, 1)
  assert.equal(sentKeys.length, 1)

  const second = await runCheckinInjection(
    { workspaceId: 'ws-1', agentIds: ['a1'], prompt: 'c', dryRun: false },
    deps
  )
  assert.equal(second.injectedCount, 0)
  assert.equal(sentKeys.length, 1)
  const lastEvent = events[events.length - 1]
  assert.equal(lastEvent.decision.ok, false)
  if (!lastEvent.decision.ok) assert.equal(lastEvent.decision.reason, 'rate_limited')
})

test('runCheckinInjection allowOverride bypasses rate limit and recent activity', async () => {
  const { deps, sentKeys } = makeDeps({
    listBindings: async () => [liveBinding('a1')],
    getLastTaskActivityAt: async () => new Date(NOW - 5_000).toISOString()
  })
  deps.lastInjectionStore.set('ws-1', 'a1', new Date(NOW - 5_000).toISOString())
  const result = await runCheckinInjection(
    { workspaceId: 'ws-1', agentIds: ['a1'], prompt: 'c', dryRun: false, options: { allowOverride: true } },
    deps
  )
  assert.equal(result.injectedCount, 1)
  assert.equal(sentKeys.length, 1)
})

test('runCheckinInjection records sendKeys errors without aborting the batch and persists failure event', async () => {
  const sentKeys: Array<{ target: string }> = []
  const { deps, events } = makeDeps({
    listBindings: async () => [
      liveBinding('failing', { tmuxPaneIndex: 1 }),
      liveBinding('ok', { tmuxPaneIndex: 2 })
    ],
    sendKeys: async (target) => {
      sentKeys.push({ target })
      if (target.endsWith('.1')) throw new Error('boom')
    }
  })
  const result = await runCheckinInjection(
    { workspaceId: 'ws-1', agentIds: ['failing', 'ok'], prompt: 'c', dryRun: false },
    deps
  )
  assert.equal(result.injectedCount, 1)
  assert.equal(result.errorCount, 1)
  const failingResult = result.results.find(r => r.agentId === 'failing')
  if (!failingResult) throw new Error('expected failing result')
  assert.equal(failingResult.injected, false)
  assert.match(failingResult.injectionError || '', /boom/)
  assert.equal(events.length, 2)
  const failingEvent = events.find(e => e.agentId === 'failing')
  const okEvent = events.find(e => e.agentId === 'ok')
  if (!failingEvent) throw new Error('expected failing event')
  if (!okEvent) throw new Error('expected ok event')
  assert.equal(failingEvent.injected, false)
  assert.match(failingEvent.injectionError || '', /boom/)
  assert.equal(okEvent.injected, true)
})

test('runCheckinInjection refuses duplicate live bindings as ambiguous_binding without sending keys', async () => {
  const { deps, sentKeys, events } = makeDeps({
    listBindings: async () => [
      liveBinding('dup', { tmuxPaneIndex: 1 }),
      liveBinding('dup', { tmuxPaneIndex: 2 }),
      liveBinding('clean', { tmuxPaneIndex: 3 })
    ]
  })
  const result = await runCheckinInjection(
    { workspaceId: 'ws-1', agentIds: ['dup', 'clean'], prompt: 'c', dryRun: false },
    deps
  )
  assert.equal(result.injectedCount, 1)
  assert.equal(result.plan.summary.ready, 1)
  assert.equal(result.plan.summary.skipped, 1)
  assert.equal(result.plan.summary.skippedByReason.ambiguous_binding, 1)
  assert.deepEqual(sentKeys.map(k => k.target), ['tns-codorq-ws-demo:0.3'])
  const dupEvent = events.find(e => e.agentId === 'dup')
  if (!dupEvent) throw new Error('expected ambiguous event for dup')
  assert.equal(dupEvent.decision.ok, false)
  if (!dupEvent.decision.ok) {
    assert.equal(dupEvent.decision.reason, 'ambiguous_binding')
    assert.match(dupEvent.decision.detail, /Multiple terminal bindings/)
    assert.match(dupEvent.decision.detail, /tns-codorq-ws-demo:0\.1/)
    assert.match(dupEvent.decision.detail, /tns-codorq-ws-demo:0\.2/)
  }
})

test('runCheckinInjection prefers the single live binding when stale history also exists', async () => {
  const { deps, sentKeys } = makeDeps({
    listBindings: async () => [
      liveBinding('agent-1', { status: 'stale', tmuxPaneIndex: 1 }),
      liveBinding('agent-1', { status: 'live', tmuxPaneIndex: 2 })
    ]
  })
  const result = await runCheckinInjection(
    { workspaceId: 'ws-1', agentIds: ['agent-1'], prompt: 'c', dryRun: false },
    deps
  )
  assert.equal(result.injectedCount, 1)
  assert.deepEqual(sentKeys.map(k => k.target), ['tns-codorq-ws-demo:0.2'])
})

test('runCheckinInjection deduplicates duplicate requested agent ids and only sends one prompt per pane', async () => {
  const { deps, sentKeys, events } = makeDeps({
    listBindings: async () => [liveBinding('dup', { tmuxPaneIndex: 1 })]
  })
  const result = await runCheckinInjection(
    { workspaceId: 'ws-1', agentIds: ['dup', 'dup', 'dup'], prompt: 'c', dryRun: false },
    deps
  )
  assert.equal(result.injectedCount, 1)
  assert.equal(result.errorCount, 0)
  assert.equal(result.plan.summary.totalRequested, 3)
  assert.equal(result.plan.summary.ready, 1)
  assert.equal(result.plan.summary.skipped, 2)
  assert.equal(result.plan.summary.skippedByReason.duplicate_agent_request, 2)
  assert.deepEqual(sentKeys, [{ target: 'tns-codorq-ws-demo:0.1', input: 'c', enter: true }])
  assert.equal(events.length, 3)
  const dupEvents = events.filter(e => !e.decision.ok)
  assert.equal(dupEvents.length, 2)
  for (const evt of dupEvents) {
    if (!evt.decision.ok) {
      assert.equal(evt.decision.reason, 'duplicate_agent_request')
      assert.match(evt.decision.detail, /appeared \d+ times/)
    }
  }
})

test('runCheckinInjection rejects empty agentIds', async () => {
  const { deps } = makeDeps()
  await assert.rejects(
    runCheckinInjection({ workspaceId: 'ws-1', agentIds: [], prompt: 'c', dryRun: true }, deps),
    /agentIds must include at least one agent/
  )
})
