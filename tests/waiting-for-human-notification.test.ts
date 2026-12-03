import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { NotificationDispatcher, type NotificationBackend, type Notification } from '../src/notifications/index.js'

function makeBackend(available = true): NotificationBackend & { calls: Notification[] } {
  const calls: Notification[] = []
  return {
    name: 'stdout' as const,
    available: () => available,
    send: (n) => { calls.push(n) },
    calls
  }
}

function makeDispatcher(opts?: { throttleMs?: number; minSeverity?: string; humanActionDelayMs?: number; openUrl?: string }, backend?: NotificationBackend) {
  const b = backend ?? makeBackend()
  const d = new NotificationDispatcher(
    {
      backends: ['stdout'],
      throttleMs: opts?.throttleMs ?? 1000,
      minSeverity: (opts?.minSeverity ?? 'low') as never,
      humanActionDelayMs: opts?.humanActionDelayMs,
      openUrl: opts?.openUrl
    },
    [b]
  )
  return { dispatcher: d, backend: b as ReturnType<typeof makeBackend> }
}

function agentStatusChangedEvent(agentId: string, state?: string, reason?: string) {
  return {
    id: 1,
    at: new Date().toISOString(),
    type: 'agent.status_changed' as const,
    workspaceId: 'ws-1',
    payload: {
      agentId,
      displayName: `Agent ${agentId}`,
      metadata: {
        activityState: state,
        waitingForHumanReason: reason
      }
    }
  }
}

function approvalCreatedEvent(approvalId: string, description: string, metadata?: Record<string, unknown>) {
  return {
    id: 2,
    at: new Date().toISOString(),
    type: 'approval.created' as const,
    workspaceId: 'ws-1',
    payload: {
      approvalId,
      agentId: 'agent-1',
      sessionId: 'session-1',
      requestType: 'shell',
      description,
      metadata
    }
  }
}

function approvalResolvedEvent(approvalId: string) {
  return {
    id: 3,
    at: new Date().toISOString(),
    type: 'approval.resolved' as const,
    workspaceId: 'ws-1',
    payload: {
      approvalId,
      agentId: 'agent-1',
      sessionId: 'session-1',
      status: 'approved',
      decidedBy: 'operator'
    }
  }
}

test('agent.status_changed waiting_for_human → dispatch with critical severity', () => {
  const { dispatcher, backend } = makeDispatcher()
  dispatcher.handleEvent(agentStatusChangedEvent('agent-1', 'waiting_for_human', 'needs input'))
  assert.equal(backend.calls.length, 1)
  assert.equal(backend.calls[0].severity, 'critical')
  assert.equal(backend.calls[0].title, 'Agent Waiting: Agent agent-1')
  assert.equal(backend.calls[0].body, 'needs input')
})

test('agent.status_changed waiting_for_human without reason → default reason used', () => {
  const { dispatcher, backend } = makeDispatcher()
  dispatcher.handleEvent(agentStatusChangedEvent('agent-1', 'waiting_for_human'))
  assert.equal(backend.calls.length, 1)
  assert.equal(backend.calls[0].body, 'Agent is waiting for operator input')
})

test('agent.status_changed non-waiting state → no dispatch', () => {
  const { dispatcher, backend } = makeDispatcher()
  dispatcher.handleEvent(agentStatusChangedEvent('agent-1', 'active'))
  dispatcher.handleEvent(agentStatusChangedEvent('agent-1', 'idle'))
  dispatcher.handleEvent(agentStatusChangedEvent('agent-1', 'blocked'))
  assert.equal(backend.calls.length, 0)
})

test('agent.status_changed waiting_for_human dedupe within throttle window', () => {
  const { dispatcher, backend } = makeDispatcher({ throttleMs: 10000 })
  dispatcher.handleEvent(agentStatusChangedEvent('agent-1', 'waiting_for_human', 'needs input'))
  dispatcher.handleEvent(agentStatusChangedEvent('agent-1', 'waiting_for_human', 'needs input'))
  assert.equal(backend.calls.length, 1)
})

test('agent.status_changed waiting_for_human different reasons → both send', () => {
  const { dispatcher, backend } = makeDispatcher({ throttleMs: 10000 })
  dispatcher.handleEvent(agentStatusChangedEvent('agent-1', 'waiting_for_human', 'needs input A'))
  dispatcher.handleEvent(agentStatusChangedEvent('agent-1', 'waiting_for_human', 'needs input B'))
  assert.equal(backend.calls.length, 2)
})

test('agent.status_changed tied to an approval is skipped so approval.created owns the alert', () => {
  const { dispatcher, backend } = makeDispatcher()
  const event = agentStatusChangedEvent('agent-1', 'waiting_for_human', 'Pending approval')
  const metadata = event.payload.metadata as Record<string, unknown>
  metadata.waitingForHumanApprovalId = 'approval-1'
  dispatcher.handleEvent(event)
  assert.equal(backend.calls.length, 0)
})

test('approval.created schedules a delayed one-shot alert with action context', async () => {
  const { dispatcher, backend } = makeDispatcher({ humanActionDelayMs: 25, openUrl: 'http://localhost:8787' })
  dispatcher.handleEvent(approvalCreatedEvent('approval-1', 'Run deploy command'))

  assert.equal(backend.calls.length, 0)
  await delay(35)

  assert.equal(backend.calls.length, 1)
  assert.equal(backend.calls[0].severity, 'critical')
  assert.equal(backend.calls[0].title, 'Approval Required: shell')
  assert.match(backend.calls[0].body, /Run deploy command/)
  assert.deepEqual(backend.calls[0].actions, [{ label: 'Open Codorq', url: 'http://localhost:8787' }])
})

test('approval.resolved before delay suppresses pending alert', async () => {
  const { dispatcher, backend } = makeDispatcher({ humanActionDelayMs: 25 })
  dispatcher.handleEvent(approvalCreatedEvent('approval-1', 'Run deploy command'))
  dispatcher.handleEvent(approvalResolvedEvent('approval-1'))

  await delay(35)

  assert.equal(backend.calls.length, 0)
})

test('approval.created uses metadata delay and redacts obvious secret values', async () => {
  const { dispatcher, backend } = makeDispatcher({ humanActionDelayMs: 1000 })
  dispatcher.handleEvent(approvalCreatedEvent('approval-1', 'Use token=xoxb-secret and api_key=super-secret', {
    operatorNotification: { delayMs: 0 }
  }))

  assert.equal(backend.calls.length, 1)
  assert.match(backend.calls[0].body, /token=\[redacted\]/)
  assert.match(backend.calls[0].body, /api_key=\[redacted\]/)
  assert.doesNotMatch(backend.calls[0].body, /super-secret|xoxb-secret/)
})
