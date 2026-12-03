import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { OperatorActionRecord } from '../src/core/service.js'
import { partialRecord } from './support/partial-shape.js'
import {
  NotificationDispatcher,
  buildOperatorSlackNotificationPayload,
  type NotificationBackend,
  type Notification
} from '../src/notifications/index.js'

function makeBackend(available = true): NotificationBackend & { calls: Notification[] } {
  const calls: Notification[] = []
  return {
    name: 'stdout' as const,
    available: () => available,
    send: (n) => { calls.push(n) },
    calls
  }
}

function makeDispatcher(opts?: { throttleMs?: number; minSeverity?: string }, backend?: NotificationBackend) {
  const b = backend ?? makeBackend()
  const d = new NotificationDispatcher(
    { backends: ['stdout'], throttleMs: opts?.throttleMs ?? 1000, minSeverity: (opts?.minSeverity ?? 'low') as never },
    [b]
  )
  return { dispatcher: d, backend: b as ReturnType<typeof makeBackend> }
}

function taskTransitionEvent(to: string, taskId = 'task-1', title = 'My Task') {
  return {
    id: 1,
    at: new Date().toISOString(),
    type: 'task.transition' as const,
    workspaceId: 'ws-1',
    payload: { taskId, title, from: 'ready', to }
  }
}

function channelEvent(topic: string, sender: string, message = 'hello') {
  return {
    id: 2,
    at: new Date().toISOString(),
    type: 'channel.posted' as const,
    workspaceId: 'ws-1',
    payload: { topic, sender, message }
  }
}

function channelEventWithMetadata(
  topic: string,
  sender: string,
  message: string,
  metadata: Record<string, unknown>
) {
  return {
    id: 2,
    at: new Date().toISOString(),
    type: 'channel.posted' as const,
    workspaceId: 'ws-1',
    payload: { topic, sender, message, metadata }
  }
}

test('task.transition blocked → dispatch with high severity', () => {
  const { dispatcher, backend } = makeDispatcher()
  dispatcher.handleEvent(taskTransitionEvent('blocked'))
  assert.equal(backend.calls.length, 1)
  assert.equal(backend.calls[0].severity, 'high')
  assert.equal(backend.calls[0].dedupeKey, 'task.transition:task-1:blocked')
})

test('task.transition ready_for_review → dispatch with medium severity', () => {
  const { dispatcher, backend } = makeDispatcher()
  dispatcher.handleEvent(taskTransitionEvent('ready_for_review'))
  assert.equal(backend.calls.length, 1)
  assert.equal(backend.calls[0].severity, 'medium')
})

test('task.transition ready_for_qa → dispatch with low severity', () => {
  const { dispatcher, backend } = makeDispatcher()
  dispatcher.handleEvent(taskTransitionEvent('ready_for_qa'))
  assert.equal(backend.calls.length, 1)
  assert.equal(backend.calls[0].severity, 'low')
})

test('task.transition qa_failed → dispatch with high severity', () => {
  const { dispatcher, backend } = makeDispatcher()
  dispatcher.handleEvent(taskTransitionEvent('qa_failed'))
  assert.equal(backend.calls.length, 1)
  assert.equal(backend.calls[0].severity, 'high')
})

test('task.transition changes_required → dispatch with medium severity', () => {
  const { dispatcher, backend } = makeDispatcher()
  dispatcher.handleEvent(taskTransitionEvent('changes_required'))
  assert.equal(backend.calls.length, 1)
  assert.equal(backend.calls[0].severity, 'medium')
})

test('task.transition to non-notify status → no dispatch', () => {
  const { dispatcher, backend } = makeDispatcher()
  dispatcher.handleEvent(taskTransitionEvent('in_progress'))
  dispatcher.handleEvent(taskTransitionEvent('done'))
  dispatcher.handleEvent(taskTransitionEvent('ready'))
  assert.equal(backend.calls.length, 0)
})

test('duplicate events within throttleMs → single send', () => {
  const { dispatcher, backend } = makeDispatcher({ throttleMs: 10000 })
  dispatcher.handleEvent(taskTransitionEvent('blocked'))
  dispatcher.handleEvent(taskTransitionEvent('blocked'))
  assert.equal(backend.calls.length, 1)
})

test('duplicate events outside throttleMs → both send', () => {
  const { dispatcher, backend } = makeDispatcher({ throttleMs: 0 })
  dispatcher.handleEvent(taskTransitionEvent('blocked'))
  dispatcher.handleEvent(taskTransitionEvent('blocked'))
  assert.equal(backend.calls.length, 2)
})

test('severity below minSeverity → dropped', () => {
  const { dispatcher, backend } = makeDispatcher({ minSeverity: 'high' })
  dispatcher.handleEvent(taskTransitionEvent('ready_for_qa'))   // low
  dispatcher.handleEvent(taskTransitionEvent('ready_for_review')) // medium
  assert.equal(backend.calls.length, 0)
  dispatcher.handleEvent(taskTransitionEvent('blocked')) // high
  assert.equal(backend.calls.length, 1)
})

test('unavailable backend filtered at construction', () => {
  const unavailable = makeBackend(false)
  const d = new NotificationDispatcher(
    { backends: ['stdout'], throttleMs: 0, minSeverity: 'low' },
    [unavailable]
  )
  d.handleEvent(taskTransitionEvent('blocked'))
  assert.equal(unavailable.calls.length, 0)
})

test('channel.posted to /lead topic from agent → dispatch', () => {
  const { dispatcher, backend } = makeDispatcher()
  dispatcher.handleEvent(channelEvent('workspace/ws/lead', 'claude-1', 'needs help'))
  assert.equal(backend.calls.length, 1)
  assert.equal(backend.calls[0].title, 'Channel: claude-1')
})

test('channel.posted transient in-progress test failure → no push notification', () => {
  const { dispatcher, backend } = makeDispatcher()
  dispatcher.handleEvent(channelEventWithMetadata(
    'workspace/ws/lead',
    'codex-1',
    'Focused tests failed while I am still fixing the task.',
    {
      kind: 'test_failure',
      taskId: 'task-1',
      taskStatus: 'in_progress',
      phase: 'validation',
      severity: 'low'
    }
  ))
  assert.equal(backend.calls.length, 0)
})

test('channel.posted transient failure with explicit operator attention → dispatch', () => {
  const { dispatcher, backend } = makeDispatcher()
  dispatcher.handleEvent(channelEventWithMetadata(
    'workspace/ws/lead',
    'codex-1',
    'Focused tests failed and operator attention is requested.',
    {
      kind: 'test_failure',
      taskId: 'task-1',
      taskStatus: 'in_progress',
      phase: 'validation',
      operatorAttention: true
    }
  ))
  assert.equal(backend.calls.length, 1)
  assert.equal(backend.calls[0].title, 'Channel: codex-1')
})

test('channel.posted durable failure status → dispatch', () => {
  const { dispatcher, backend } = makeDispatcher()
  dispatcher.handleEvent(channelEventWithMetadata(
    'workspace/ws/lead',
    'codex-1',
    'QA failed after final validation.',
    {
      kind: 'test_failure',
      taskId: 'task-1',
      taskStatus: 'qa_failed',
      durableFailure: true
    }
  ))
  assert.equal(backend.calls.length, 1)
})

test('channel.posted to /instructions topic → dispatch', () => {
  const { dispatcher, backend } = makeDispatcher()
  dispatcher.handleEvent(channelEvent('workspace/ws/instructions', 'codex-1', 'do this'))
  assert.equal(backend.calls.length, 1)
})

test('channel.posted from codorq system sender → skipped', () => {
  const { dispatcher, backend } = makeDispatcher()
  dispatcher.handleEvent(channelEvent('workspace/ws/lead', 'codorq', 'system msg'))
  assert.equal(backend.calls.length, 0)
})

test('channel.posted to non-lead non-instructions topic → skipped', () => {
  const { dispatcher, backend } = makeDispatcher()
  dispatcher.handleEvent(channelEvent('workspace/ws/general', 'claude-1', 'hello'))
  dispatcher.handleEvent(channelEvent('workspace/ws/role/dev', 'claude-1', 'hello'))
  assert.equal(backend.calls.length, 0)
})

test('channel.posted with empty sender → skipped', () => {
  const { dispatcher, backend } = makeDispatcher()
  dispatcher.handleEvent(channelEvent('workspace/ws/lead', '', 'anon msg'))
  assert.equal(backend.calls.length, 0)
})

test('different taskId events do not collapse under throttle', () => {
  const { dispatcher, backend } = makeDispatcher({ throttleMs: 10000 })
  dispatcher.handleEvent(taskTransitionEvent('blocked', 'task-1'))
  dispatcher.handleEvent(taskTransitionEvent('blocked', 'task-2'))
  assert.equal(backend.calls.length, 2)
})

test('operator Slack payload includes safe context and redacts secrets', () => {
  const payload = buildOperatorSlackNotificationPayload(partialRecord<OperatorActionRecord>({
    id: 'approval-1',
    approvalId: 'approval-1',
    workspaceId: 'ws-1',
    workspaceTitle: 'Workspace One',
    agentId: 'agent-1',
    agentDisplayName: 'cx-one',
    sessionId: 'session-1',
    requestType: 'permission_prompt',
    kind: 'permission_prompt',
    description: 'Run command',
    reason: 'Run command with api_key=secret123 and token=secret456',
    taskTitle: 'Deploy task',
    status: 'pending',
    createdAt: new Date().toISOString(),
    ageMs: 1000,
    safeActions: ['approve', 'deny', 'open_codorq'],
    notification: { status: 'pending', channel: 'ui', pushAfter: new Date(Date.now() + 60_000).toISOString() }
  }), { enabled: true, channel: '#ops', openUrl: 'http://127.0.0.1:4173/app' })

  assert.equal(payload.channel, '#ops')
  assert.match(String(payload.text), /Workspace One/)
  assert.match(String(payload.text), /cx-one/)
  assert.match(String(payload.text), /Deploy task/)
  assert.match(String(payload.text), /api_key=\[redacted\]/)
  assert.match(String(payload.text), /token=\[redacted\]/)
  assert.match(String(payload.text), /Review sensitive commands/)
})


test('manual reset reminders notify the operator once per durable reminder timestamp', () => {
  const { dispatcher, backend } = makeDispatcher()
  const event = { id: 99, at: new Date().toISOString(), type: 'context.reminder' as const, workspaceId: 'ws-1',
    payload: { cycleId: 'same-cycle', remindedAt: '2026-10-09T12:00:00Z', title: 'Manual /clear pending for named agent (%pane)', message: 'Operator owns action; ordinary work continues.', hard: false } }
  dispatcher.handleEvent(event)
  dispatcher.handleEvent(event)
  assert.equal(backend.calls.length, 1)
  assert.equal(backend.calls[0].severity, 'medium')
  dispatcher.handleEvent({ ...event, payload: { ...event.payload, remindedAt: '2026-10-09T12:20:00Z', hard: true } })
  assert.equal(backend.calls.length, 2)
  assert.equal(backend.calls[1].severity, 'high')
})

test('an expired unacknowledged lead wake notifies the operator at high severity once per delivery', () => {
  const { dispatcher, backend } = makeDispatcher()
  const event = { id: 100, at: new Date().toISOString(), type: 'lead.wake_unacknowledged' as const, workspaceId: 'ws-1',
    payload: { agentId: 'lead-1', displayName: 'cl-lead', sessionId: 'sess-1', target: 'codorq:1.2', pendingSec: 1260, deliveryStartedAt: 1_800_000_000_000 } }
  dispatcher.handleEvent(event)
  dispatcher.handleEvent(event)
  assert.equal(backend.calls.length, 1)
  assert.equal(backend.calls[0].severity, 'high')
  assert.match(backend.calls[0].title, /cl-lead/)
  assert.match(backend.calls[0].body, /codorq:1\.2/)
  assert.match(backend.calls[0].body, /21 min/)
})
