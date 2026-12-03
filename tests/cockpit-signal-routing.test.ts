import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  entityNavigation,
  parseSignalPrimaryRoute,
  primaryActionNavigation,
  primaryActionRouteNavigation,
  signalToSelectedEntity,
  applyRouteParamsToUrl,
  navigationTarget
} from '../web/src/cockpit/signal-routing.js'
import type { AttentionSignal, SelectedEntity } from '../web/src/cockpit/types.js'

function withLocation<T>(initialUrl: string, run: (getUrl: () => string) => T): T {
  let currentUrl = initialUrl
  const fakeWindow = {
    location: { href: currentUrl },
    history: {
      replaceState: (_state: unknown, _title: string, url: string) => {
        currentUrl = url
        fakeWindow.location.href = url
      }
    }
  }
  const original = (globalThis as any).window
  ;(globalThis as any).window = fakeWindow
  try {
    return run(() => currentUrl)
  } finally {
    ;(globalThis as any).window = original
  }
}

function signal(input: Partial<AttentionSignal> & Pick<AttentionSignal, 'subject'>): AttentionSignal {
  return {
    id: input.id ?? 'sig-1',
    category: input.category ?? 'failed_qa',
    severity: input.severity ?? 'high',
    workspaceId: input.workspaceId ?? 'ws1',
    subject: input.subject,
    reason: input.reason ?? 'reason',
    detectedAt: input.detectedAt ?? '2026-06-05T00:00:00.000Z',
    primaryAction: input.primaryAction,
    requiresOperator: input.requiresOperator ?? false,
    leadActionable: input.leadActionable ?? false
  }
}

test('signal route parsing preserves tab and query parameters', () => {
  const parsed = parseSignalPrimaryRoute('/?tab=channels&topic=workspace%2Fws1%2Flead&agentId=a-1')

  assert.equal(parsed.tab, 'channels')
  assert.equal(parsed.params.get('topic'), 'workspace/ws1/lead')
  assert.equal(parsed.params.get('agentId'), 'a-1')
})

test('attention signal entity preserves route-specific ids for QA and task context', () => {
  const selected = signalToSelectedEntity(signal({
    subject: { kind: 'qa', id: 'qa-fallback', label: 'QA failed' },
    primaryAction: { label: 'View QA', route: '/?tab=review&qaId=qa-actual&taskId=task-123' }
  }))

  assert.deepEqual(selected, {
    kind: 'qa',
    id: 'qa-actual',
    workspaceId: 'ws1',
    label: 'QA failed',
    taskId: 'task-123'
  })
})

test('primary action navigation keeps fallback tab while retaining route params', () => {
  const nav = primaryActionNavigation(signal({
    subject: { kind: 'agent', id: 'agent-fallback', label: 'Agent' },
    primaryAction: { label: 'Inspect Agent', route: '/?tab=agents&agentId=agent-1&workspaceId=ws1' }
  }), 'tasks')

  assert.equal(nav.tab, 'agents')
  assert.equal(nav.params.get('agentId'), 'agent-1')
  assert.equal(nav.params.get('workspaceId'), 'ws1')
})

test('signal navigation overwrites stale URL workspace scope with the signal workspace', () => {
  const nav = primaryActionNavigation(signal({
    workspaceId: 'codorq-runtime',
    subject: { kind: 'task', id: 'task-123', label: 'Task' },
    primaryAction: { label: 'Open task', route: '/?tab=tasks&taskId=task-123' }
  }), 'home')

  assert.equal(nav.params.get('taskId'), 'task-123')
  assert.equal(nav.params.get('workspaceId'), 'codorq-runtime')
})

test('full task navigation carries the selected task and workspace', () => {
  const nav = entityNavigation({
    kind: 'task',
    id: 'task-123',
    workspaceId: 'codorq-runtime',
    label: 'Task'
  }, 'home')

  assert.equal(nav.tab, 'tasks')
  assert.equal(nav.params.get('taskId'), 'task-123')
  assert.equal(nav.params.get('workspaceId'), 'codorq-runtime')
})

test('full task navigation clears a stale workspace scope when the selected entity has no workspace', () => {
  withLocation('http://codorq.local/app?workspaceId=stale-workspace&taskId=stale-task', (getUrl) => {
    const nav = entityNavigation({
      kind: 'task',
      id: 'task-123',
      label: 'Task'
    }, 'home')
    const url = applyRouteParamsToUrl(new URL(getUrl()), nav.params)
    assert.equal(url.searchParams.get('taskId'), 'task-123')
    assert.equal(url.searchParams.get('workspaceId'), null)
  })
})

test('Action Inbox primary route navigation normalizes query-style task routes', () => {
  const nav = primaryActionRouteNavigation('/?tab=tasks&taskId=task-123&workspaceId=ws1', 'home')

  assert.equal(nav.tab, 'tasks')
  assert.equal(nav.params.get('taskId'), 'task-123')
  assert.equal(nav.params.get('workspaceId'), 'ws1')
})

test('Action Inbox primary route navigation normalizes agent and channel routes', () => {
  const agentNav = primaryActionRouteNavigation('/?tab=agents&agentId=agent-456', 'tasks')
  assert.equal(agentNav.tab, 'agents')
  assert.equal(agentNav.params.get('agentId'), 'agent-456')

  const channelNav = primaryActionRouteNavigation('/?tab=channels&topic=workspace%2Fws1%2Flead', 'tasks')
  assert.equal(channelNav.tab, 'channels')
  assert.equal(channelNav.params.get('topic'), 'workspace/ws1/lead')
})

test('applyRouteParamsToUrl clears a foreign taskId left by a previously clicked row when navigating to an agent (0dc3ed4c)', () => {
  withLocation('http://codorq.local/app?tab=tasks&taskId=stale-task-1&workspaceId=ws1', (getUrl) => {
    const agentNav = primaryActionRouteNavigation('/?tab=agents&agentId=agent-1', 'tasks')
    const url = applyRouteParamsToUrl(new URL(getUrl()), agentNav.params)
    assert.equal(url.searchParams.get('agentId'), 'agent-1')
    assert.equal(url.searchParams.get('taskId'), null, 'a taskId left by a previous row must not survive an unrelated agent navigation')
  })
})

test('applyRouteParamsToUrl clears stale entity params even when the new navigation carries none', () => {
  withLocation('http://codorq.local/app?tab=agents&agentId=agent-1', (getUrl) => {
    const url = applyRouteParamsToUrl(new URL(getUrl()), new URLSearchParams())
    assert.equal(url.searchParams.get('agentId'), null)
  })
})

// Task 0b7ff5cc AC4/AC5: OperatorActionInbox's onSelect sets selectedEntity without a matching
// selectedSignal, so the Inspector's primary action previously had no route to read and degraded
// to a bare tab switch carrying no taskId -- opening whatever the Tasks tab's own prior state had
// selected instead of the entity the operator actually clicked (task 3821b8bd repro).
test('entityNavigation builds a scoped route directly from a selected entity, with no signal involved', () => {
  const entity: SelectedEntity = { kind: 'task', id: 'task-3821b8bd', workspaceId: 'ws1', label: 'Fresh Claude Opus 5 proposal' }
  const nav = entityNavigation(entity, 'home')
  assert.equal(nav.tab, 'tasks')
  assert.equal(nav.params.get('taskId'), 'task-3821b8bd')
})

test('entityNavigation falls back to the given tab when there is no entity at all', () => {
  const nav = entityNavigation(null, 'home')
  assert.equal(nav.tab, 'home')
  assert.equal(nav.params.size, 0)
})

test('primary action navigation falls back to the selected entity when the signal carries no usable route', () => {
  const entity: SelectedEntity = { kind: 'task', id: 'task-3821b8bd', workspaceId: 'ws1', label: 'Fresh Claude Opus 5 proposal' }
  // No signal at all -- the exact shape OperatorActionInbox's onSelect produces.
  const navNoSignal = primaryActionNavigation(null, 'home', entity)
  assert.equal(navNoSignal.tab, 'tasks', 'must resolve to the entity it actually has, not the generic home fallback')
  assert.equal(navNoSignal.params.get('taskId'), 'task-3821b8bd', 'must not open whatever task the Tasks tab last happened to have selected')

  // A signal is present but its own route is empty -- same fallback applies.
  const navEmptyRoute = primaryActionNavigation(
    signal({ subject: { kind: 'task', id: 'task-3821b8bd', label: 'Fresh Claude Opus 5 proposal' } }),
    'home',
    entity
  )
  assert.equal(navEmptyRoute.tab, 'tasks')
  assert.equal(navEmptyRoute.params.get('taskId'), 'task-3821b8bd')

  // A signal with a real route is untouched by the entity fallback.
  const navWithRoute = primaryActionNavigation(
    signal({
      subject: { kind: 'task', id: 'task-3821b8bd', label: 'Fresh Claude Opus 5 proposal' },
      primaryAction: { label: 'Open task', route: '/?tab=tasks&taskId=task-3821b8bd' }
    }),
    'home',
    entity
  )
  assert.equal(navWithRoute.tab, 'tasks')
  assert.equal(navWithRoute.params.get('taskId'), 'task-3821b8bd')
})

test('applyRouteParamsToUrl never writes a tab param, preserving React-state-driven tab selection', () => {
  withLocation('http://codorq.local/app', (getUrl) => {
    const agentNav = primaryActionRouteNavigation('/?tab=agents&agentId=agent-1', 'tasks')
    const url = applyRouteParamsToUrl(new URL(getUrl()), agentNav.params)
    assert.equal(url.searchParams.has('tab'), false)
    assert.equal(url.searchParams.get('agentId'), 'agent-1')
  })
})

// Task 6fc6d62c (D4/D5): the Tasks tab opens a task only from the stable #tasks/<id> route, and
// scope params ride on the destination instead of being written onto the origin entry.
test('navigationTarget turns a task navigation into the stable #tasks/<id> route and keeps the scope', () => {
  const target = navigationTarget(entityNavigation({ kind: 'task', id: 'task/with slash', label: 'Task', workspaceId: 'ws1' }, 'tasks'))
  assert.equal(target.tab, 'tasks')
  assert.equal(target.route, 'tasks/task%2Fwith%20slash')
  assert.equal(target.params.get('taskId'), null, 'the task id is the route, never a query param')
  assert.equal(target.params.get('workspaceId'), 'ws1')
})

test('navigationTarget leaves non-task destinations and their entity params untouched', () => {
  const target = navigationTarget(primaryActionRouteNavigation('/?tab=agents&agentId=agent-1', 'tasks'))
  assert.equal(target.tab, 'agents')
  assert.equal(target.route, undefined)
  assert.equal(target.params.get('agentId'), 'agent-1')
})

test('applyRouteParamsToUrl is pure: the origin location is never rewritten', () => {
  withLocation('http://codorq.local/app?workspaceId=ws1&pane=inspector#home', (getUrl) => {
    const origin = getUrl()
    const destination = applyRouteParamsToUrl(new URL(origin), new URLSearchParams({ workspaceId: 'ws1' }))
    assert.equal(destination.searchParams.get('pane'), 'inspector', 'unmanaged view state is carried, not dropped')
    assert.equal(getUrl(), origin, 'the entry being left is untouched')
  })
})
