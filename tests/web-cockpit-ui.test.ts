import assert from 'node:assert/strict'
import test from 'node:test'
import * as React from 'react'
import { act } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createRoot } from 'react-dom/client'
import { JSDOM } from 'jsdom'
import { MemoryRecordDetail } from '../web/src/memory/MemoryRecordDetail.js'
import { MemoryTab } from '../web/src/MemoryTab.js'
import { MemoryHierarchy } from '../web/src/memory/MemoryHierarchy.js'
import type { LessonRecord, MemoryRecordDetail as MemoryRecordDetailType, MemoryStats, TaskNode, TaskReviewTimeline } from '../web/src/types.js'
import { activeLessonCountLabel, loadMemoryOverview } from '../web/src/memory/overviewState.js'
import { isCurrentMemoryOptionsRequest, loadMemoryOptions } from '../web/src/memory/optionsState.js'
import { resolveTaskAssignee } from '../web/src/tasks/taskAssignee.js'
import { TaskRow } from '../web/src/tasks/TaskRow.js'
import { TaskInspectorPanel } from '../web/src/tasks/TaskInspectorPanel.js'
import { ReviewTimelineSection } from '../web/src/tasks/ReviewTimeline.js'
import { App } from '../web/src/App.js'
import { CockpitTab } from '../web/src/CockpitTab.js'
import { ToastProvider } from '../web/src/useToast.js'
import {
  readRememberedWorkspaceScope,
  rememberWorkspaceScope,
  subscribeToWorkspaceScope,
  urlWithWorkspaceId,
  workspaceIdFromUrl,
  workspaceScopeFromUrlOrPreference,
  writeWorkspaceRouteToUrl,
  writeWorkspaceIdToUrl
} from '../web/src/shared/workspaceScope.js'
import { TaskReference } from '../web/src/cockpit/TaskReference.js'
import { collapseRepeats, eventLabel, eventSubject } from '../web/src/cockpit/ActivitySpine.js'
import { attentionSignalToInboxItem } from '../web/src/cockpit/operator-inbox.js'
import { entityNavigation, navigationTarget, signalToSelectedEntity } from '../web/src/cockpit/signal-routing.js'
import {
  attentionSignalTaskId,
  compactTaskId,
  liveEventTaskId,
  taskEventTitle
} from '../web/src/cockpit/task-reference.js'
import type { AttentionSignal, LiveEvent } from '../web/src/cockpit/types.js'
import { PortfolioView } from '../web/src/tasks/PortfolioView.js'
import { kpiSummariesForScope } from '../web/src/workspaces/kpiScope.js'
import type { WorkspaceSummary } from '../web/src/types.js'
import {
  compareReviewQueueTasks,
  findTaskById,
  isReviewQueueStatus,
  matchesReviewQuery
} from '../web/src/review/reviewQueue.js'

;(globalThis as typeof globalThis & { React: typeof React }).React = React

function task(overrides: Partial<TaskNode> = {}): TaskNode {
  return {
    id: 'e15a7e8e-2aa0-4616-95b2-f606be6ad24f',
    listId: 'work::workspace-codorq-runtime',
    title: 'Cockpit UI defects',
    status: 'ready_for_review',
    priority: 1,
    complexity: 1,
    createdAt: '2026-07-26T15:03:40.933Z',
    updatedAt: '2026-07-26T15:04:20.715Z',
    dependsOn: [],
    blockedBy: [],
    isReady: false,
    ...overrides
  }
}

test('memory record detail tolerates missing runtime arrays', () => {
  const record = {
    id: 'memory-1',
    title: 'Legacy record',
    updatedAt: '2026-07-26T15:04:20.715Z',
    preview: 'legacy',
    workspaceId: 'codorq-runtime',
    namespace: 'work',
    category: 'lesson',
    body: 'Body',
    frontmatter: {},
    auditLog: undefined,
    relatedLinks: undefined
  } as unknown as MemoryRecordDetailType

  const html = renderToStaticMarkup(React.createElement(MemoryRecordDetail, { record }))
  assert.match(html, /No audit metadata recorded/)
  assert.match(html, /No linked memories found/)
})

test('memory hierarchy tolerates missing nested runtime arrays', () => {
  const workspaces = [{
    id: 'global',
    title: 'Global',
    namespaces: [{
      name: 'work',
      lastUpdatedAt: '2026-07-26T15:04:20.715Z',
      count: 1,
      categories: undefined
    }]
  }] as unknown as Parameters<typeof MemoryHierarchy>[0]['workspaces']

  const html = renderToStaticMarkup(React.createElement(MemoryHierarchy, {
    workspaces,
    selection: { workspaceId: 'global' },
    onSelect: () => undefined
  }))
  assert.match(html, /Global/)
  assert.match(html, /No records yet/)
})

test('task assignee falls back to scheduler metadata', () => {
  const assigned = task({
    metadata: {
      assignedAgentId: 'codex-codorq-runtime-202',
      assignedDisplayName: 'cx-codorq-delta'
    }
  })

  assert.deepEqual(resolveTaskAssignee(assigned), {
    id: 'codex-codorq-runtime-202',
    label: 'cx-codorq-delta',
    ownerFamily: undefined
  })
  assert.equal(resolveTaskAssignee(task()).label, 'unassigned')
})

test('ownerAgent is family provenance, not a current assignment', () => {
  const owned = task({
    ownerAgent: 'codex',
    metadata: { assignedDisplayName: 'different-agent' }
  })
  const resolved = resolveTaskAssignee(owned, (id) => id === 'codex' ? 'Codex family' : undefined)
  assert.equal(resolved.label, 'unassigned')
  assert.equal(resolved.id, undefined)
  assert.equal(resolved.ownerFamily, 'codex')
})

test('task rows expose a visible short ID and an accessible full-ID copy action', () => {
  const item = task()
  const html = renderToStaticMarkup(React.createElement(TaskRow, {
    task: item,
    selected: false,
    onSelect: () => undefined
  }))

  assert.match(html, />e15a7e8e</)
  assert.match(html, /Copy task ID e15a7e8e-2aa0-4616-95b2-f606be6ad24f/)
})

const cockpitTaskId = '12345678-1234-4234-8234-123456789abc'

function attentionSignal(overrides: Partial<AttentionSignal>): AttentionSignal {
  return {
    id: 'signal-1',
    category: 'failed_qa',
    severity: 'high',
    workspaceId: 'ws-1',
    subject: { kind: 'qa', id: 'qa-result-1', label: 'QA failed' },
    reason: 'A check failed',
    detectedAt: '2026-08-21T05:00:00.000Z',
    ...overrides,
    requiresOperator: overrides.requiresOperator ?? false,
    leadActionable: overrides.leadActionable ?? false
  }
}

test('task-related Cockpit signals expose one task identity regardless of subject kind', () => {
  const taskSignal = attentionSignal({
    subject: { kind: 'task', id: cockpitTaskId, label: 'Implement task references' }
  })
  const qaSignal = attentionSignal({ taskId: cockpitTaskId })
  const reviewSignal = attentionSignal({
    subject: { kind: 'review', id: 'finding-1', label: 'Review finding' },
    primaryAction: { label: 'Open task', route: `/?tab=tasks&taskId=${cockpitTaskId}` }
  })
  const agentSignal = attentionSignal({
    subject: { kind: 'agent', id: 'agent-1', label: 'cx-codorq-beta' },
    taskId: undefined,
    primaryAction: undefined
  })
  const taskRelatedAgentSignal = attentionSignal({
    subject: { kind: 'agent', id: 'agent-2', label: 'cl-codorq-gamma' },
    taskId: cockpitTaskId,
    primaryAction: undefined
  })

  assert.equal(attentionSignalTaskId(taskSignal), cockpitTaskId)
  assert.equal(attentionSignalTaskId(qaSignal), cockpitTaskId)
  assert.equal(attentionSignalTaskId(reviewSignal), cockpitTaskId)
  assert.equal(attentionSignalTaskId(agentSignal), undefined)
  assert.equal(attentionSignalTaskId(taskRelatedAgentSignal), cockpitTaskId)
  assert.equal(attentionSignalToInboxItem(qaSignal).taskId, cockpitTaskId)
  assert.equal(signalToSelectedEntity(qaSignal)?.taskId, cockpitTaskId)
})

test('finding and agent event labels use producer identities and honest sparse fallbacks', () => {
  const base = { id: 42, at: '2026-08-21T05:02:00.000Z', workspaceId: 'ws-1' }
  const created: LiveEvent = { ...base, type: 'finding.created', payload: { findingId: 'finding-1', taskId: cockpitTaskId, severity: 'high', status: 'open' } }
  const updated: LiveEvent = { ...base, type: 'finding.updated', payload: { findingId: 'finding-2', taskId: cockpitTaskId, status: 'fixed' } }
  assert.equal(eventLabel(created), 'finding: finding-1')
  assert.equal(eventLabel(updated), 'finding updated: finding-2')
  assert.deepEqual(eventSubject(created), { kind: 'review', id: 'finding-1', taskId: cockpitTaskId, workspaceId: 'ws-1', label: 'finding-1' })
  const navigation = entityNavigation(eventSubject(created), 'tasks')
  assert.equal(navigation.tab, 'review')
  assert.equal(navigation.params.get('findingId'), 'finding-1')
  assert.equal(navigation.params.get('workspaceId'), 'ws-1')
  assert.equal(liveEventTaskId(created), cockpitTaskId)
  const titled: LiveEvent = { ...created, payload: { id: 'legacy-id', findingId: 'finding-1', title: 'Useful title', taskId: cockpitTaskId } }
  assert.equal(eventLabel(titled), 'finding: Useful title')
  assert.equal(eventSubject(titled)?.id, 'finding-1')
  assert.equal(eventLabel({ ...created, payload: { id: 'legacy-id' } }), 'finding: legacy-id')
  assert.equal(eventLabel({ ...updated, payload: {} }), 'finding updated: details unavailable')
  assert.equal(eventSubject({ ...updated, payload: {} }), null)
  const agent: LiveEvent = { ...base, type: 'agent.status_changed', payload: { agentId: 'agent-1', displayName: 'Agent One' } }
  assert.equal(eventLabel(agent), 'agent status: unavailable')
  assert.deepEqual(eventSubject(agent), { kind: 'agent', id: 'agent-1', taskId: undefined, workspaceId: 'ws-1', label: 'Agent One' })
  assert.equal(entityNavigation(eventSubject(agent), 'tasks').params.get('workspaceId'), 'ws-1')
  assert.equal(eventLabel({ ...agent, payload: { agentId: 'agent-1', status: 'expired' } }), 'agent status: expired')
  const otherAgent: LiveEvent = { ...agent, id: 43, payload: { agentId: 'agent-2' } }
  assert.equal(collapseRepeats([agent, otherAgent]).length, 2, 'same unknown status must not collapse distinct agent targets')
  assert.equal(collapseRepeats([{ ...agent, payload: {} }, { ...agent, id: 44, payload: {} }]).length, 2, 'unknown identities are not assumed equal')
  assert.equal(collapseRepeats([agent, { ...agent, id: 45 }])[0].count, 2)
  assert.equal(eventLabel({ ...agent, type: 'agent.heartbeat', payload: { agentId: 'agent-1' } }), 'agent heartbeat: agent-1')
  assert.equal(eventLabel({ ...agent, type: 'agent.registered', payload: {} }), 'agent registered: identity unavailable')
})

test('task-related Cockpit events keep task identity structured and titles free of raw UUIDs', () => {
  const taskEvent: LiveEvent = {
    id: 1,
    type: 'task.updated',
    at: '2026-08-21T05:00:00.000Z',
    workspaceId: 'ws-1',
    payload: { taskId: cockpitTaskId, taskDisplayRef: `Implement task references (${cockpitTaskId})`, status: 'in_progress' }
  }
  const qaEvent: LiveEvent = {
    id: 2,
    type: 'qa.added',
    at: '2026-08-21T05:01:00.000Z',
    workspaceId: 'ws-1',
    payload: { id: 'qa-result-1', taskId: cockpitTaskId, outcome: 'fail' }
  }
  const reviewEvent: LiveEvent = {
    id: 3,
    type: 'finding.created',
    at: '2026-08-21T05:02:00.000Z',
    workspaceId: 'ws-1',
    payload: { id: 'finding-1', taskId: cockpitTaskId, title: 'A review finding' }
  }
  const unrelatedEvent: LiveEvent = {
    id: 4,
    type: 'channel.posted',
    at: '2026-08-21T05:03:00.000Z',
    workspaceId: 'ws-1',
    payload: { topic: 'workspace/ws-1/lead' }
  }

  assert.equal(liveEventTaskId(taskEvent), cockpitTaskId)
  assert.equal(taskEventTitle(taskEvent), 'Implement task references')
  assert.equal(liveEventTaskId(qaEvent), cockpitTaskId)
  assert.equal(eventSubject(qaEvent)?.taskId, cockpitTaskId)
  assert.equal(liveEventTaskId(reviewEvent), cockpitTaskId)
  assert.equal(eventSubject(reviewEvent)?.taskId, cockpitTaskId)
  assert.equal(liveEventTaskId(unrelatedEvent), undefined)
  assert.equal(eventSubject(unrelatedEvent)?.taskId, undefined)
})

test('Cockpit task reference opens and copies the same full task UUID accessibly', () => {
  const html = renderToStaticMarkup(React.createElement(TaskReference, {
    taskId: cockpitTaskId,
    onOpen: () => undefined
  }))

  assert.equal(compactTaskId(cockpitTaskId), '12345678')
  assert.match(html, />12345678</)
  assert.match(html, new RegExp(`title="Open task ${cockpitTaskId}"`))
  assert.match(html, new RegExp(`aria-label="Open task ${cockpitTaskId}"`))
  assert.match(html, new RegExp(`aria-label="Copy task ID ${cockpitTaskId}"`))
})

test('portfolio view renders children grouped by metadata.summaryTaskId', () => {
  const summary = {
    listId: 'work::workspace-codorq-runtime',
    totalTasks: 2,
    statusCounts: { ready: 1, ready_for_review: 1 },
    portfolio: {
      totalSummaries: 1,
      activeSummaries: 1,
      parkedSummaries: 0,
      archivedSummaries: 0,
      rows: [{
        id: 'initiative-1',
        title: 'Initiative Alpha',
        status: 'in_progress' as const,
        priority: 1,
        updatedAt: '2026-08-22T00:00:00.000Z',
        active: true,
        parked: false,
        archived: false,
        childCount: 1,
        stageCounts: { ready: 1 },
        priorityCounts: { P1: 1 },
        blockers: [],
        bottlenecks: [],
        staleAssignments: [],
        nextActions: []
      }],
      truncated: false
    },
    activeSprint: { summaryRows: [], executionRows: [], truncated: false },
    parkedBacklog: { totalTasks: 0, statusCounts: {}, sample: [], truncated: false },
    archive: { totalTasks: 0, statusCounts: {} },
    bottlenecks: [],
    staleAssignments: [],
    nextActions: [],
    note: 'fixture'
  }
  const child = task({
    id: 'child-1',
    title: 'Grouped child',
    status: 'ready',
    metadata: { summaryTaskId: 'initiative-1' }
  })
  const orphan = task({
    id: 'orphan-1',
    title: 'Unresolved child',
    metadata: { summaryTaskId: 'missing-initiative' }
  })

  const html = renderToStaticMarkup(React.createElement(PortfolioView, {
    summary,
    tasks: [child, orphan],
    selectedTaskId: '',
    onSelect: () => undefined
  }))

  assert.match(html, /Initiative Alpha[\s\S]*Grouped child/)
  assert.match(html, /Unparented or unresolved[\s\S]*Unresolved child/)
  assert.doesNotMatch(html, /Unparented or unresolved[\s\S]*Grouped child/)
})

test('task inspector renders actionable dependency links in both directions', () => {
  const blocker = task({
    id: '11111111-1111-4111-8111-111111111111',
    title: 'Resolve upstream blocker',
    status: 'in_progress'
  })
  const selected = task({
    id: '22222222-2222-4222-8222-222222222222',
    title: 'Selected task',
    dependsOn: [blocker.id],
    blockedBy: [blocker.id]
  })
  const dependent = task({
    id: '33333333-3333-4333-8333-333333333333',
    title: 'Downstream blocked task',
    status: 'blocked',
    dependsOn: [selected.id],
    blockedBy: [selected.id]
  })
  const html = renderToStaticMarkup(React.createElement(TaskInspectorPanel, {
    task: selected,
    tasks: [blocker, selected, dependent],
    namespace: 'work',
    onSelectTask: () => undefined
  }))

  assert.match(html, /Depends on/)
  assert.match(html, /Blocked by/)
  assert.match(html, /Blocks/)
  assert.match(html, /Open related task Resolve upstream blocker/)
  assert.match(html, /Open related task Downstream blocked task/)
  assert.match(html, />11111111</)
  assert.match(html, />33333333</)
})

test('task inspector degrades to an ID reference when a related task is not in the graph', () => {
  const selected = task({
    id: '22222222-2222-4222-8222-222222222222',
    title: 'Selected task',
    dependsOn: ['44444444-4444-4444-8444-444444444444'],
    blockedBy: ['44444444-4444-4444-8444-444444444444']
  })
  const html = renderToStaticMarkup(React.createElement(TaskInspectorPanel, {
    task: selected,
    tasks: [selected],
    namespace: 'work',
    onSelectTask: () => undefined
  }))

  const relationLists = html.match(/<ul class="task-relation-list">[\s\S]*?<\/ul>/g) || []
  assert.equal(relationLists.length, 2)
  for (const list of relationLists) {
    assert.match(list, /class="task-relation-fallback"/)
    assert.match(list, />44444444</)
    assert.doesNotMatch(list, /<button/)
  }
  assert.doesNotMatch(html, /Open related task/)
  assert.match(html, /<button[^>]*aria-label="About task completion and delivery"/)
})

test('cancelled task with a recorded decision and no artifact states both, and subordinates the stale instruction', () => {
  const cancelled = task({
    id: '3821b8bd-ae70-4b3b-bc49-06f78bc2d15b',
    title: 'Fresh Claude Opus 5 proposal: independent narrative and demo concept for the OTS talk',
    description: 'Produce an independent 18-20 minute OTS talk proposal from the submitted paper...',
    status: 'cancelled',
    metadata: {
      blockedReason: 'Independence precondition already void on arrival.',
      waitingForHumanReason: 'Waive independence, retry isolated, or cancel this proposal lane',
      handoff: {
        summary: 'Cancelled in codorq-runtime by prior operator decision. Repeat later as a new task in a genuinely isolated workspace.'
      }
    }
  })

  const html = renderToStaticMarkup(React.createElement(TaskInspectorPanel, {
    task: cancelled,
    namespace: 'work',
    onSelectTask: () => undefined
  }))

  assert.match(html, /Cancelled — no artifact was produced/)
  assert.match(html, /Repeat later as a new task in a genuinely isolated workspace/)
  assert.match(html, /Original instruction \(stale/)
})

test('cancelled task with a produced artifact names it instead of "no artifact was produced"', () => {
  const cancelled = task({
    status: 'cancelled',
    metadata: {
      handoff: { summary: 'Superseded by a later revision; work is preserved on its own branch.' },
      evidence: { branch: 'fix/example-superseded', commit: 'abc1234' }
    }
  })

  const html = renderToStaticMarkup(React.createElement(TaskInspectorPanel, {
    task: cancelled,
    namespace: 'work',
    onSelectTask: () => undefined
  }))

  assert.match(html, /Cancelled — artifact: fix\/example-superseded/)
  assert.doesNotMatch(html, /no artifact was produced/)
})

test('cancelled task with no recorded metadata still shows an honest cancellation note, not a silent guess', () => {
  const cancelled = task({ status: 'cancelled', metadata: undefined })

  const html = renderToStaticMarkup(React.createElement(TaskInspectorPanel, {
    task: cancelled,
    namespace: 'work',
    onSelectTask: () => undefined
  }))

  assert.match(html, /Cancelled — no artifact was produced/)
  assert.match(html, /No reason was recorded for this cancellation\./)
})

test('a non-cancelled task renders no cancellation note and keeps the description open', () => {
  const active = task({ status: 'in_progress', description: 'Do the thing.', metadata: {} })

  const html = renderToStaticMarkup(React.createElement(TaskInspectorPanel, {
    task: active,
    namespace: 'work',
    onSelectTask: () => undefined
  }))

  assert.doesNotMatch(html, /Cancelled —/)
  assert.match(html, /<summary>Description<\/summary>/)
})

test('review queue helpers recognize workflow statuses and task IDs', () => {
  const items = [
    task(),
    task({ id: 'a35bdfcc-8952-440b-83da-4ae0df0457f5', status: 'qa_in_progress', title: 'Channel read QA' })
  ]

  assert.equal(isReviewQueueStatus('ready_for_review'), true)
  assert.equal(isReviewQueueStatus('qa_in_progress'), true)
  assert.equal(isReviewQueueStatus('done'), false)
  assert.equal(matchesReviewQuery(items[1], 'channel read', 'Codorq Runtime'), true)
  assert.equal(matchesReviewQuery(items[1], 'codorq runtime', 'Codorq Runtime'), true)
  assert.equal(findTaskById(items, 'a35bdfcc')?.id, items[1].id)
})

test('review queue order can prioritize recency or task priority', () => {
  const olderCritical = task({
    id: 'older-critical',
    priority: 0,
    updatedAt: '2026-07-20T10:00:00.000Z'
  })
  const newerNormal = task({
    id: 'newer-normal',
    priority: 2,
    updatedAt: '2026-07-26T10:00:00.000Z'
  })

  assert.deepEqual(
    [olderCritical, newerNormal]
      .sort((left, right) => compareReviewQueueTasks(left, right, 'recent'))
      .map((item) => item.id),
    ['newer-normal', 'older-critical']
  )
  assert.deepEqual(
    [newerNormal, olderCritical]
      .sort((left, right) => compareReviewQueueTasks(left, right, 'priority'))
      .map((item) => item.id),
    ['older-critical', 'newer-normal']
  )
})

test('memory overview keeps the half that loaded when the other request fails', async () => {
  const stats = { docs: { total: 12, byScope: {} }, lessons: { total: 7 }, topTopics: [] } as unknown as MemoryStats
  const lesson = { id: 'l1', title: 'Lesson', insight: 'x', category: 'process', updatedAt: '2026-08-02T00:00:00.000Z' } as unknown as LessonRecord

  const statsFailed = await loadMemoryOverview({
    fetchStats: async () => { throw new Error('stats endpoint 500') },
    fetchLessons: async () => ({ lessons: [lesson] })
  })
  assert.deepEqual(statsFailed.lessons, [lesson], 'a failed stats request must not discard the lessons that arrived')
  assert.equal(statsFailed.stats, null)
  assert.match(statsFailed.statsError, /stats endpoint 500/)
  assert.equal(statsFailed.lessonsError, '', 'and must not be reported against the request that succeeded')

  const lessonsFailed = await loadMemoryOverview({
    fetchStats: async () => ({ stats }),
    fetchLessons: async () => { throw new Error('lessons endpoint 500') }
  })
  assert.equal(lessonsFailed.stats, stats, 'and the reverse holds')
  assert.match(lessonsFailed.lessonsError, /lessons endpoint 500/)
  assert.equal(lessonsFailed.statsError, '')
})

test('memory filter options preserve a recoverable error and load on retry', async () => {
  const failed = await loadMemoryOptions(async () => { throw new Error('options endpoint unavailable') })
  assert.equal(failed.options, null)
  assert.match(failed.error, /options endpoint unavailable/)

  const loaded = await loadMemoryOptions(async () => ({
    ok: true,
    namespace: 'work',
    scopes: ['repo'],
    agents: [],
    memoryTypes: [],
    topics: [],
    dayOptions: [7]
  }))
  assert.equal(loaded.error, '')
  assert.deepEqual(loaded.options?.scopes, ['repo'])
  assert.equal(isCurrentMemoryOptionsRequest(2, 2), true, 'the current namespace response may update state')
  assert.equal(isCurrentMemoryOptionsRequest(1, 2), false, 'a slower previous namespace response must be ignored')
})

test('the active lesson badge never reports zero for a store it could not read', () => {
  const stats = { lessons: { total: 7 } } as unknown as MemoryStats

  assert.equal(activeLessonCountLabel({ stats, lessons: [], lessonsError: '' }), '7 active', 'stats win when present')
  assert.equal(
    activeLessonCountLabel({ stats: null, lessons: [{ id: 'l1' } as unknown as LessonRecord], lessonsError: '' }),
    '1 active',
    'a failed stats request falls back to the sample that did load'
  )
  assert.equal(
    activeLessonCountLabel({ stats: null, lessons: [], lessonsError: 'boom' }),
    'count unavailable',
    'but a failed lessons request knows nothing about the store and must not claim zero'
  )
  assert.equal(
    activeLessonCountLabel({ stats: null, lessons: [], lessonsError: '' }),
    '0 active',
    'a genuinely empty store still reads as empty'
  )
})

// Task 4bcd579d gave workspace scope one derivation for every tab, so the Workspaces tab can no
// longer keep a selection that disagrees with the rest of the app. Task 1926fe68 made
// #workspaces/<id>[/<view>] a documented direct link: that route names its workspace, so it scopes
// the page on its own and wins over a disagreeing query, exactly as navigate() and generated links
// write it. Every other route reads ?workspaceId=.
test('workspace scope comes from a workspace route, otherwise from the query parameter', () => {
  assert.equal(
    workspaceIdFromUrl(new URL('http://localhost/app/?workspaceId=codorq-runtime#workspaces/other-workspace')),
    'other-workspace'
  )
  assert.equal(
    workspaceIdFromUrl(new URL('http://localhost/app/?workspaceId=codorq-runtime#review')),
    'codorq-runtime'
  )
  assert.equal(
    workspaceIdFromUrl(new URL('http://localhost/app/#workspaces/codorq-runtime/board')),
    'codorq-runtime',
    'a hash-only workspace link carries its scope'
  )
  assert.equal(
    workspaceIdFromUrl(new URL('http://localhost/app/?workspaceId=codorq-runtime#workspaces')),
    'codorq-runtime',
    'the unscoped directory route names no workspace, so the query still applies'
  )
})

test('cockpit hydrates its scope label from the current URL', () => {
  const previousWindow = globalThis.window
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { location: { href: 'http://localhost/app/?workspaceId=orb2#home' } }
  })
  try {
    const html = renderToStaticMarkup(React.createElement(
      ToastProvider,
      null,
      React.createElement(CockpitTab, {
        namespace: 'work',
        onNavigate: () => undefined
      })
    ))
    assert.match(html, /cockpit-header-scope-label[^>]*>orb2</)
    // The label is read-only: the global picker in App.tsx's header is the only place scope
    // can be changed from, so Cockpit must not render its own scope <select>.
    assert.doesNotMatch(html, /<select[^>]*id="cockpit-scope"/)
  } finally {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: previousWindow })
  }
})

test('workspace URL updates preserve unrelated route state and remove All cleanly', () => {
  const current = new URL('http://localhost/app/?taskId=task-1&taskQuery=abc#review')
  const scoped = urlWithWorkspaceId(current, 'codorq-runtime')
  assert.equal(scoped.searchParams.get('workspaceId'), 'codorq-runtime')
  assert.equal(scoped.searchParams.get('taskId'), 'task-1')
  assert.equal(scoped.searchParams.get('taskQuery'), 'abc')
  assert.equal(scoped.hash, '#review')
  assert.equal(current.searchParams.has('workspaceId'), false, 'the helper must not mutate its input URL')

  const all = urlWithWorkspaceId(scoped, undefined)
  assert.equal(all.searchParams.has('workspaceId'), false)
  assert.equal(all.searchParams.get('taskId'), 'task-1')
  assert.equal(all.hash, '#review')
})

test('cockpit scope changes create history entries while ordinary scope sync replaces them', () => {
  const calls: Array<{ kind: 'push' | 'replace'; url: string }> = []
  const previousWindow = globalThis.window
  const history = {
    pushState: (_state: unknown, _unused: string, url?: string | URL | null) => {
      calls.push({ kind: 'push', url: String(url) })
    },
    replaceState: (_state: unknown, _unused: string, url?: string | URL | null) => {
      calls.push({ kind: 'replace', url: String(url) })
    }
  }
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      location: { href: 'http://localhost/app/?taskId=task-1#home' },
      history
    }
  })
  try {
    writeWorkspaceIdToUrl('orb2', false)
    writeWorkspaceIdToUrl(undefined)
  } finally {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: previousWindow })
  }

  assert.deepEqual(calls.map((call) => call.kind), ['push', 'replace'])
  assert.equal(new URL(calls[0].url).searchParams.get('workspaceId'), 'orb2')
  assert.equal(new URL(calls[0].url).searchParams.get('taskId'), 'task-1')
  assert.equal(new URL(calls[1].url).searchParams.has('workspaceId'), false)
})

test('workspace scope subscriptions restore Back and Forward URL state', () => {
  let href = 'http://localhost/app/?workspaceId=first#home'
  let popstate: (() => void) | undefined
  const observed: string[] = []
  const previousWindow = globalThis.window
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      location: {
        get href() { return href }
      },
      addEventListener: (type: string, listener: () => void) => {
        if (type === 'popstate') popstate = listener
      },
      removeEventListener: (type: string, listener: () => void) => {
        if (type === 'popstate' && popstate === listener) popstate = undefined
      }
    }
  })
  try {
    const unsubscribe = subscribeToWorkspaceScope((workspaceId) => observed.push(workspaceId))
    href = 'http://localhost/app/?workspaceId=second#tasks'
    popstate?.()
    href = 'http://localhost/app/#home'
    popstate?.()
    unsubscribe()
    assert.equal(popstate, undefined)
  } finally {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: previousWindow })
  }

  assert.deepEqual(observed, ['second', ''])
})

test('workspace picker remembers selected and All scopes, while an explicit URL always wins', () => {
  const values = new Map<string, string>()
  const previousWindow = globalThis.window
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { localStorage: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value)
    } }
  })
  try {
    rememberWorkspaceScope('work', 'workspace-a')
    assert.equal(readRememberedWorkspaceScope('work'), 'workspace-a')
    assert.equal(readRememberedWorkspaceScope('ops'), undefined, 'scope preference is namespace-specific')
    assert.equal(workspaceScopeFromUrlOrPreference(new URL('http://localhost/app'), 'work'), 'workspace-a')
    assert.equal(workspaceScopeFromUrlOrPreference(new URL('http://localhost/app?workspaceId=url-choice'), 'work'), 'url-choice')
    assert.equal(workspaceScopeFromUrlOrPreference(new URL('http://localhost/app?workspaceId='), 'work'), '', 'an explicit All URL beats a remembered workspace')

    rememberWorkspaceScope('work', undefined)
    assert.equal(readRememberedWorkspaceScope('work'), '', 'All is remembered separately from no prior choice')
    assert.equal(workspaceScopeFromUrlOrPreference(new URL('http://localhost/app'), 'work'), '')
  } finally {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: previousWindow })
  }
})

test('workspace picker route writes keep scope and local command route in one history entry', () => {
  let href = 'http://localhost/app#home'
  const calls: Array<{ method: string; url: string }> = []
  const previousWindow = globalThis.window
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      location: { get href() { return href } },
      history: {
        pushState: (_state: unknown, _title: string, url: string) => { calls.push({ method: 'push', url }); href = url },
        replaceState: (_state: unknown, _title: string, url: string) => { calls.push({ method: 'replace', url }); href = url }
      },
      dispatchEvent: () => true
    }
  })
  try {
    writeWorkspaceRouteToUrl('workspace-a', 'workspaces/workspace-a')
    writeWorkspaceRouteToUrl(undefined, 'home', true)
  } finally {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: previousWindow })
  }
  assert.deepEqual(calls.map((call) => call.method), ['push', 'replace'])
  assert.equal(new URL(calls[0].url).searchParams.get('workspaceId'), 'workspace-a')
  assert.equal(new URL(calls[0].url).hash, '#workspaces/workspace-a')
  assert.equal(new URL(calls[1].url).searchParams.has('workspaceId'), false)
  assert.equal(new URL(calls[1].url).hash, '#home')
})

test('mounted App opens the selected workspace Overview from the picker and restores it on a fresh visit', async () => {
  const makeDom = (url: string) => new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url })
  const dom = makeDom('http://localhost/app')
  const globals = ['window', 'document', 'navigator', 'localStorage', 'HTMLElement', 'HTMLSelectElement', 'Event', 'MouseEvent', 'EventSource', 'fetch', 'IS_REACT_ACT_ENVIRONMENT'] as const
  const previous = Object.fromEntries(globals.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  const workspace = {
    id: 'workspace-a', title: 'Workspace A', namespace: 'work', paths: ['/tmp/workspace-a'],
    status: 'active', leadState: 'missing', createdAt: '2026-01-01', updatedAt: '2026-01-01'
  }
  const bootstrap = {
    workspace, agents: [], roleBriefs: [], consistencyChecks: [],
    tasks: { assignedToMe: [], readyForMyRoles: {}, blockedRelevant: [] },
    reviews: { openFindings: [] }, qa: { recentResults: [] },
    brief: { blockers: [], openFindings: [], qaSignals: [], memoryHighlights: [], text: 'Workspace A brief' }
  }
  let configuredNamespace = 'work'
  let workspaceListFails = false
  let delayConfig = false
  let resolveConfig: ((value: Response) => void) | undefined
  const opsWorkspace = { ...workspace, id: 'ops-ws', title: 'Ops Workspace', namespace: 'ops' }
  const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  })
  const fetchMock = async (input: string | URL | Request) => {
    const url = String(input)
    if (url === '/api/config') {
      const body = { ok: true, namespace: configuredNamespace, defaultNamespace: configuredNamespace, namespaces: ['work', 'ops'], humanName: 'Operator', channel: {} }
      if (delayConfig) return new Promise<Response>((resolve) => { resolveConfig = resolve })
      return response(body)
    }
    if (url.startsWith('/api/workspaces?')) {
      if (workspaceListFails) return response({ error: 'temporary unavailable' }, 503)
      return response({ workspaces: url.includes('namespace=ops') ? [opsWorkspace] : [workspace] })
    }
    if (url.startsWith('/api/workspaces/summaries?')) return response({ summaries: [] })
    if (url.startsWith('/api/workspaces/bootstrap?')) return response({ bootstrap })
    if (url.startsWith('/api/tasks/graph?')) return response({ graph: { tasks: [], dependencies: [] }, events: [] })
    if (url.startsWith('/api/workspaces/sessions?')) return response({ sessions: [] })
    if (url.startsWith('/api/workspaces/lead-transitions?')) return response({ transitions: [] })
    if (url.startsWith('/api/channels/topics?')) return response({ topics: [] })
    if (url.startsWith('/api/attention?')) return response({ signals: [], events: [] })
    throw new Error(`Unexpected request: ${url}`)
  }
  class EventSourceStub {
    onopen?: () => void
    onerror?: () => void
    onmessage?: (event: { data: string }) => void
    addEventListener() {}
    removeEventListener() {}
    close() {}
  }
  Object.defineProperties(globalThis, {
    window: { configurable: true, writable: true, value: dom.window },
    document: { configurable: true, writable: true, value: dom.window.document },
    navigator: { configurable: true, writable: true, value: dom.window.navigator },
    localStorage: { configurable: true, writable: true, value: dom.window.localStorage },
    HTMLElement: { configurable: true, writable: true, value: dom.window.HTMLElement },
    HTMLSelectElement: { configurable: true, writable: true, value: dom.window.HTMLSelectElement },
    Event: { configurable: true, writable: true, value: dom.window.Event },
    MouseEvent: { configurable: true, writable: true, value: dom.window.MouseEvent },
    EventSource: { configurable: true, writable: true, value: EventSourceStub },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, writable: true, value: true },
    fetch: { configurable: true, writable: true, value: fetchMock }
  })

  let root = createRoot(dom.window.document.getElementById('root')!)
  const flush = async () => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
      await Promise.resolve()
    })
  }
  try {
    await act(async () => { root.render(React.createElement(App)) })
    await flush()
    const picker = dom.window.document.getElementById('workspace-scope-picker') as HTMLSelectElement | null
    assert.ok(picker, 'the shared workspace picker is mounted')
    await act(async () => {
      picker.value = 'workspace-a'
      picker.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
      await Promise.resolve()
    })
    await flush()
    assert.equal(new URL(dom.window.location.href).searchParams.get('workspaceId'), 'workspace-a')
    assert.equal(dom.window.location.hash, '#home')
    assert.equal(dom.window.document.querySelector('.cockpit-page-title')?.textContent, 'Cockpit')
    assert.equal(picker.selectedOptions[0]?.textContent, 'Workspace A')
    assert.equal(dom.window.localStorage.getItem('codorq-workspace-scope.work'), 'workspace-a')
    await act(async () => {
      picker.value = ''
      picker.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
      await Promise.resolve()
    })
    await flush()
    assert.equal(new URL(dom.window.location.href).searchParams.has('workspaceId'), false)
    assert.equal(dom.window.location.hash, '#home')
    assert.equal(dom.window.localStorage.getItem('codorq-workspace-scope.work'), 'all')
    assert.match(dom.window.document.body.textContent || '', /All workspaces/)
    await act(async () => {
      picker.value = 'workspace-a'
      picker.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
      await Promise.resolve()
    })
    await flush()
    assert.equal(new URL(dom.window.location.href).searchParams.get('workspaceId'), 'workspace-a')
    assert.equal(dom.window.location.hash, '#home')
    await act(async () => root.unmount())

    const freshVisit = makeDom('http://localhost/app')
    freshVisit.window.localStorage.setItem('codorq-workspace-scope.work', 'workspace-a')
    Object.defineProperties(globalThis, {
      window: { configurable: true, writable: true, value: freshVisit.window },
      document: { configurable: true, writable: true, value: freshVisit.window.document },
      navigator: { configurable: true, writable: true, value: freshVisit.window.navigator },
      localStorage: { configurable: true, writable: true, value: freshVisit.window.localStorage },
      HTMLElement: { configurable: true, writable: true, value: freshVisit.window.HTMLElement },
      HTMLSelectElement: { configurable: true, writable: true, value: freshVisit.window.HTMLSelectElement },
      Event: { configurable: true, writable: true, value: freshVisit.window.Event },
      MouseEvent: { configurable: true, writable: true, value: freshVisit.window.MouseEvent },
      EventSource: { configurable: true, writable: true, value: EventSourceStub },
      fetch: { configurable: true, writable: true, value: fetchMock }
    })
    root = createRoot(freshVisit.window.document.getElementById('root')!)
    await act(async () => { root.render(React.createElement(App)) })
    await flush()
    assert.equal(new URL(freshVisit.window.location.href).searchParams.get('workspaceId'), 'workspace-a')
    assert.equal(freshVisit.window.location.hash, '#home')
    assert.equal(freshVisit.window.document.querySelector('.cockpit-page-title')?.textContent, 'Cockpit')
    const namespacePicker = freshVisit.window.document.getElementById('namespace') as HTMLSelectElement
    await act(async () => {
      namespacePicker.value = 'ops'
      namespacePicker.dispatchEvent(new freshVisit.window.Event('change', { bubbles: true }))
      await Promise.resolve()
    })
    await flush()
    assert.equal(new URL(freshVisit.window.location.href).searchParams.has('workspaceId'), false)
    assert.equal(freshVisit.window.location.hash, '#home')
    assert.equal((freshVisit.window.document.getElementById('workspace-scope-picker') as HTMLSelectElement).value, '')
    assert.match(freshVisit.window.document.body.textContent || '', /Workspace scope cleared while switching to ops/)
    await act(async () => root.unmount())

    const namespaceStartup = makeDom('http://localhost/app')
    namespaceStartup.window.localStorage.setItem('codorq-workspace-scope.work', 'workspace-a')
    configuredNamespace = 'ops'
    Object.defineProperties(globalThis, {
      window: { configurable: true, writable: true, value: namespaceStartup.window },
      document: { configurable: true, writable: true, value: namespaceStartup.window.document },
      navigator: { configurable: true, writable: true, value: namespaceStartup.window.navigator },
      localStorage: { configurable: true, writable: true, value: namespaceStartup.window.localStorage },
      HTMLElement: { configurable: true, writable: true, value: namespaceStartup.window.HTMLElement },
      HTMLSelectElement: { configurable: true, writable: true, value: namespaceStartup.window.HTMLSelectElement },
      Event: { configurable: true, writable: true, value: namespaceStartup.window.Event },
      MouseEvent: { configurable: true, writable: true, value: namespaceStartup.window.MouseEvent },
      EventSource: { configurable: true, writable: true, value: EventSourceStub },
      fetch: { configurable: true, writable: true, value: fetchMock }
    })
    root = createRoot(namespaceStartup.window.document.getElementById('root')!)
    await act(async () => { root.render(React.createElement(App)) })
    await flush()
    assert.equal(new URL(namespaceStartup.window.location.href).searchParams.has('workspaceId'), false, 'startup does not restore a preference from the placeholder namespace')
    assert.equal(namespaceStartup.window.localStorage.getItem('codorq-workspace-scope.ops'), null, 'startup does not persist a fabricated All choice in the configured namespace')
    assert.doesNotMatch(namespaceStartup.window.document.body.textContent || '', /not available in ops/, 'startup does not report a cross-namespace false fallback')
    await act(async () => root.unmount())

    const failedWorkspaceList = makeDom('http://localhost/app?workspaceId=workspace-a#workspaces/workspace-a')
    failedWorkspaceList.window.localStorage.setItem('codorq-workspace-scope.work', 'workspace-a')
    configuredNamespace = 'work'
    workspaceListFails = true
    Object.defineProperties(globalThis, {
      window: { configurable: true, writable: true, value: failedWorkspaceList.window },
      document: { configurable: true, writable: true, value: failedWorkspaceList.window.document },
      navigator: { configurable: true, writable: true, value: failedWorkspaceList.window.navigator },
      localStorage: { configurable: true, writable: true, value: failedWorkspaceList.window.localStorage },
      HTMLElement: { configurable: true, writable: true, value: failedWorkspaceList.window.HTMLElement },
      HTMLSelectElement: { configurable: true, writable: true, value: failedWorkspaceList.window.HTMLSelectElement },
      Event: { configurable: true, writable: true, value: failedWorkspaceList.window.Event },
      MouseEvent: { configurable: true, writable: true, value: failedWorkspaceList.window.MouseEvent },
      EventSource: { configurable: true, writable: true, value: EventSourceStub },
      fetch: { configurable: true, writable: true, value: fetchMock }
    })
    root = createRoot(failedWorkspaceList.window.document.getElementById('root')!)
    await act(async () => { root.render(React.createElement(App)) })
    await flush()
    assert.equal(new URL(failedWorkspaceList.window.location.href).searchParams.get('workspaceId'), 'workspace-a', 'a transient workspace-list failure preserves explicit URL scope')
    assert.equal(failedWorkspaceList.window.location.hash, '#home', 'a transient workspace-list failure preserves the workspace route')
    assert.equal(failedWorkspaceList.window.localStorage.getItem('codorq-workspace-scope.work'), 'workspace-a', 'a transient workspace-list failure preserves the remembered choice')
    assert.doesNotMatch(failedWorkspaceList.window.document.body.textContent || '', /not available in work/, 'a transient request failure does not claim that the workspace is missing')
    await act(async () => root.unmount())

    const delayedConfigVisit = makeDom('http://localhost/app?workspaceId=ops-ws#workspaces/ops-ws')
    configuredNamespace = 'ops'
    workspaceListFails = false
    delayConfig = true
    resolveConfig = undefined
    Object.defineProperties(globalThis, {
      window: { configurable: true, writable: true, value: delayedConfigVisit.window },
      document: { configurable: true, writable: true, value: delayedConfigVisit.window.document },
      navigator: { configurable: true, writable: true, value: delayedConfigVisit.window.navigator },
      localStorage: { configurable: true, writable: true, value: delayedConfigVisit.window.localStorage },
      HTMLElement: { configurable: true, writable: true, value: delayedConfigVisit.window.HTMLElement },
      HTMLSelectElement: { configurable: true, writable: true, value: delayedConfigVisit.window.HTMLSelectElement },
      Event: { configurable: true, writable: true, value: delayedConfigVisit.window.Event },
      MouseEvent: { configurable: true, writable: true, value: delayedConfigVisit.window.MouseEvent },
      EventSource: { configurable: true, writable: true, value: EventSourceStub },
      fetch: { configurable: true, writable: true, value: fetchMock }
    })
    root = createRoot(delayedConfigVisit.window.document.getElementById('root')!)
    try {
      await act(async () => { root.render(React.createElement(App)) })
      await flush()
      assert.ok(resolveConfig, 'the configuration request remains pending while the placeholder workspace list resolves')
      assert.equal(new URL(delayedConfigVisit.window.location.href).searchParams.get('workspaceId'), 'ops-ws', 'the explicit cross-namespace link survives the placeholder list response')
      assert.equal(delayedConfigVisit.window.location.hash, '#home')
      assert.equal(delayedConfigVisit.window.localStorage.getItem('codorq-workspace-scope.work'), null, 'the placeholder list does not fabricate a work All preference')
      assert.doesNotMatch(delayedConfigVisit.window.document.body.textContent || '', /not available in work/, 'the placeholder namespace does not report a false missing-workspace state')

      await act(async () => {
        resolveConfig!(response({ ok: true, namespace: 'ops', defaultNamespace: 'ops', namespaces: ['work', 'ops'], humanName: 'Operator', channel: {} }))
        resolveConfig = undefined
        delayConfig = false
        await Promise.resolve()
      })
      await flush()
      assert.equal(new URL(delayedConfigVisit.window.location.href).searchParams.get('workspaceId'), 'ops-ws', 'the explicit link remains scoped after the real namespace loads')
      assert.equal(delayedConfigVisit.window.location.hash, '#home')
      assert.equal(delayedConfigVisit.window.localStorage.getItem('codorq-workspace-scope.ops'), null, 'an explicit link does not become a fabricated saved choice')
      assert.doesNotMatch(delayedConfigVisit.window.document.body.textContent || '', /not available/, 'a workspace present in the configured namespace has no fallback message')
    } finally {
      await act(async () => root.unmount())
      delayedConfigVisit.window.close()
    }

    // Task 3f6ec8e2: an approval link names its namespace; a Cockpit whose default is another one
    // must open that namespace instead of clearing the workspace as missing.
    const namespaceLink = makeDom('http://localhost/app?namespace=ops&workspaceId=ops-ws#home')
    configuredNamespace = 'work'
    Object.defineProperties(globalThis, {
      window: { configurable: true, writable: true, value: namespaceLink.window },
      document: { configurable: true, writable: true, value: namespaceLink.window.document },
      navigator: { configurable: true, writable: true, value: namespaceLink.window.navigator },
      localStorage: { configurable: true, writable: true, value: namespaceLink.window.localStorage },
      HTMLElement: { configurable: true, writable: true, value: namespaceLink.window.HTMLElement },
      HTMLSelectElement: { configurable: true, writable: true, value: namespaceLink.window.HTMLSelectElement },
      Event: { configurable: true, writable: true, value: namespaceLink.window.Event },
      MouseEvent: { configurable: true, writable: true, value: namespaceLink.window.MouseEvent },
      EventSource: { configurable: true, writable: true, value: EventSourceStub },
      fetch: { configurable: true, writable: true, value: fetchMock }
    })
    root = createRoot(namespaceLink.window.document.getElementById('root')!)
    try {
      await act(async () => { root.render(React.createElement(App)) })
      await flush()
      assert.equal((namespaceLink.window.document.getElementById('namespace') as HTMLSelectElement).value, 'ops', 'the linked namespace is selected over the runtime default')
      assert.equal(new URL(namespaceLink.window.location.href).searchParams.get('workspaceId'), 'ops-ws', 'the linked workspace stays in scope')
      assert.equal(namespaceLink.window.location.hash, '#home')
      assert.doesNotMatch(namespaceLink.window.document.body.textContent || '', /not available/)
      const namespacePicker = namespaceLink.window.document.getElementById('namespace') as HTMLSelectElement
      await act(async () => {
        namespacePicker.value = 'work'
        namespacePicker.dispatchEvent(new namespaceLink.window.Event('change', { bubbles: true }))
        await Promise.resolve()
      })
      await flush()
      assert.equal(new URL(namespaceLink.window.location.href).searchParams.has('namespace'), false, 'a deliberate switch drops the link namespace so a reload keeps the choice')
    } finally {
      await act(async () => root.unmount())
      namespaceLink.window.close()
    }
  } finally {
    Object.entries(previous).forEach(([key, descriptor]) => {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    })
  }
})

// Regression for task 3ac3fc39: every Cockpit OPEN TASK control used to call the selection
// handler, which only set local inspector state. Post-restart browser QA found the buttons inert
// from the operator's point of view -- no URL change, so nothing was reload-safe or shareable,
// while Work > Tasks resolved the same task correctly through ?taskId=...#tasks. These tests pin
// both halves: the navigation the handler performs, and the wiring in each of the four surfaces.
test('opening a task from the Cockpit writes a reload-safe canonical task route', () => {
  const taskId = '12345678-1111-2222-3333-444455556666'
  const calls: Array<{ kind: 'push' | 'replace'; url: string }> = []
  const previousWindow = globalThis.window
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      // Scope deliberately set to a DIFFERENT workspace than the task's own, which is the case
      // the AC calls out: the task must open even when the current scope excludes it.
      location: { href: 'http://localhost/app?workspaceId=other-workspace#home' },
      history: {
        pushState: (_s: unknown, _u: string, url?: string | URL | null) => {
          calls.push({ kind: 'push', url: String(url) })
        },
        replaceState: (_s: unknown, _u: string, url?: string | URL | null) => {
          calls.push({ kind: 'replace', url: String(url) })
        }
      }
    }
  })
  try {
    const navigation = entityNavigation(
      { kind: 'task', id: taskId, workspaceId: 'codorq-runtime', label: 'Some task' },
      'tasks'
    )
    assert.equal(navigation.tab, 'tasks', 'a task entity must route to the Tasks tab')
    assert.equal(navigation.params.get('taskId'), taskId, 'the exact task id must travel in the route')
    assert.equal(
      navigation.params.get('workspaceId'),
      'codorq-runtime',
      "the task's OWN workspace must win over the current cockpit scope"
    )
    // Task 6fc6d62c: the task id becomes the stable route, the scope rides on the destination, and
    // nothing is written onto the entry being left.
    const target = navigationTarget(navigation)
    assert.equal(target.route, `tasks/${encodeURIComponent(taskId)}`)
    assert.equal(target.params.get('taskId'), null)
    assert.equal(target.params.get('workspaceId'), 'codorq-runtime')
  } finally {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: previousWindow })
  }

  assert.equal(calls.length, 0, 'no URL write on the origin entry')
})

test('every Cockpit surface routes its OPEN TASK control through the navigation handler, not selection', async () => {
  const { readFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const surfaces = ['AttentionRail', 'OperatorActionInbox', 'OperatorFeed', 'ActivitySpine']

  for (const surface of surfaces) {
    const source = readFileSync(join(process.cwd(), 'web', 'src', 'cockpit', `${surface}.tsx`), 'utf8')
    const opens = source.match(/onOpen=\{\(\) => (\w+)\(/g) || []
    assert.ok(opens.length > 0, `${surface} must render at least one TaskReference onOpen handler`)
    for (const open of opens) {
      assert.match(
        open,
        /onOpenTask\($/,
        `${surface} wires TaskReference onOpen to ${open} -- it must call onOpenTask so the click actually navigates`
      )
    }
  }

  // And the container must supply that handler to every surface it still mounts, or the prop would
  // be dead. The attention rail left the Cockpit with the bounded bands (task 9074a25f).
  const container = readFileSync(join(process.cwd(), 'web', 'src', 'CockpitTab.tsx'), 'utf8')
  const mounted = surfaces.filter((surface) => container.includes(`<${surface}`))
  assert.deepEqual(mounted, ['OperatorActionInbox', 'OperatorFeed'])
  const events = readFileSync(join(process.cwd(), 'web', 'src', 'EventsTab.tsx'), 'utf8')
  assert.match(events, /<ActivitySpine[^>]+onSelect=\{open\} onOpenTask=\{open\}/)
  assert.equal(
    (container.match(/onOpenTask=\{handleOpenTask\}/g) || []).length,
    mounted.length,
    'CockpitTab must pass handleOpenTask to every surface that renders a task reference'
  )
})

test('cockpit hides the global workspace matrix while a workspace is in scope (bb6d33e9 AC1)', () => {
  const previousWindow = globalThis.window
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { location: { href: 'http://localhost/app/?workspaceId=codorq-runtime#home' } }
  })
  try {
    const html = renderToStaticMarkup(React.createElement(
      ToastProvider,
      null,
      React.createElement(CockpitTab, { namespace: 'work', onNavigate: () => undefined })
    ))
    assert.doesNotMatch(html, /cockpit-workspace-matrix/)
    assert.match(html, /cockpit-scoped-footer/)
    assert.match(html, /Showing only codorq-runtime\./)
    assert.match(html, /Change workspace using the top workspace picker/ )
    assert.doesNotMatch(html, /Show all workspaces/)
  } finally {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: previousWindow })
  }
})

test('cockpit shows the workspace matrix only in the global scope and labels it as such (bb6d33e9 AC1)', () => {
  const previousWindow = globalThis.window
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { location: { href: 'http://localhost/app/#home' } }
  })
  try {
    const html = renderToStaticMarkup(React.createElement(
      ToastProvider,
      null,
      React.createElement(CockpitTab, { namespace: 'work', onNavigate: () => undefined })
    ))
    assert.match(html, /cockpit-workspace-matrix/)
    assert.match(html, /<h4>All workspaces<\/h4>/)
    assert.match(html, /global view/)
    assert.doesNotMatch(html, /cockpit-scoped-footer/)
  } finally {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: previousWindow })
  }
})

test('workspace KPI strip aggregates only the focused workspace in command mode (75302ef9 AC1)', () => {
  const summaries = [
    { workspace: { id: 'codorq-runtime' }, taskCounts: { total: 120, blocked: 4 } },
    { workspace: { id: 'orb2' }, taskCounts: { total: 2000, blocked: 29 } }
  ] as unknown as WorkspaceSummary[]
  assert.deepEqual(kpiSummariesForScope(summaries, 'codorq-runtime').map((s) => s.workspace.id), ['codorq-runtime'])
  assert.deepEqual(kpiSummariesForScope(summaries, undefined).map((s) => s.workspace.id), ['codorq-runtime', 'orb2'])
  assert.deepEqual(kpiSummariesForScope(summaries, 'unknown'), [], 'a focused workspace without a summary renders no strip rather than the global one')
})

test('review timeline renders rounds chronologically and keeps accepted findings distinct from fixed ones', () => {
  const timeline: TaskReviewTimeline = {
    taskId: 'task-1',
    rounds: 2,
    entries: [
      { id: 'event:1', at: '2026-09-02T10:00:00.000Z', round: 1, kind: 'handoff', title: 'Handed off for review (round 1)', actorAgentId: 'dev-1', evidence: { branch: 'feat/x', commit: 'c1c1c1c' } },
      { id: 'finding:f1:opened', at: '2026-09-02T10:05:00.000Z', round: 1, kind: 'finding_opened', title: 'Finding opened: Missing guard', actorAgentId: 'rev-1', finding: { id: 'f1', severity: 'high', title: 'Missing guard', status: 'open', resolution: 'open', blocking: true } },
      { id: 'event:2', at: '2026-09-02T10:06:00.000Z', round: 1, kind: 'review_verdict', title: 'Review round 1: changes required', status: { from: 'review_in_progress', to: 'changes_required' } },
      { id: 'finding:f1:resolved', at: '2026-09-02T11:00:00.000Z', round: 1, kind: 'finding_resolved', title: 'Finding fixed: Missing guard', actorAgentId: 'dev-1', finding: { id: 'f1', severity: 'high', title: 'Missing guard', status: 'fixed', resolution: 'fixed', blocking: true } },
      { id: 'event:3', at: '2026-09-02T11:10:00.000Z', round: 2, kind: 'handoff', title: 'Handed off for review (round 2)', evidence: { branch: 'feat/x', commit: 'c2c2c2c' } },
      { id: 'finding:f2:opened', at: '2026-09-02T11:20:00.000Z', round: 2, kind: 'finding_opened', title: 'Finding recorded as accepted as residual risk (not fixed): Review pass', finding: { id: 'f2', severity: 'low', title: 'Review pass', status: 'accepted', resolution: 'accepted_residual_risk', blocking: false } },
      { id: 'qa:q1', at: '2026-09-02T12:00:00.000Z', round: 2, kind: 'qa_result', title: 'QA result: pass', qa: { id: 'q1', outcome: 'pass' } }
    ]
  }
  const html = renderToStaticMarkup(React.createElement(ReviewTimelineSection, {
    timeline,
    agentLabel: (id: string) => (id === 'dev-1' ? 'cl-codorq-delta' : undefined)
  }))

  assert.match(html, /Review timeline \(2 rounds\)/)
  const round1 = html.indexOf('Review round 1</li>')
  const fixed = html.indexOf('Finding fixed: Missing guard')
  const round2 = html.indexOf('Review round 2</li>')
  const pass = html.indexOf('QA result: pass')
  assert.ok(round1 > -1 && fixed > round1 && round2 > fixed && pass > round2, 'rounds and entries appear in chronological order')
  assert.match(html, /feat\/x @ c1c1c1c/)
  assert.match(html, /feat\/x @ c2c2c2c/)
  assert.match(html, /cl-codorq-delta/)
  assert.match(html, /rev-1/)
  const openedState = html.indexOf('Finding state: still open')
  const fixedState = html.indexOf('Finding state: fixed')
  assert.ok(openedState > -1 && fixedState > openedState, 'the opening row remains open until the later durable fixed transition')
  assert.match(html, /Finding state: fixed/)
  assert.match(html, /Finding state: accepted as residual risk \(not fixed\)/)
  assert.match(html, /timeline-resolution-accepted_residual_risk/)
  assert.match(html, /blocking/)
})

test('review timeline states when no durable review history exists and the inspector keeps the findings and QA sections', () => {
  const emptyHtml = renderToStaticMarkup(React.createElement(ReviewTimelineSection, { timeline: null }))
  assert.match(emptyHtml, /Review timeline \(0 rounds\)/)
  assert.match(emptyHtml, /No review history recorded yet\./)

  const panelHtml = renderToStaticMarkup(React.createElement(TaskInspectorPanel, {
    task: task({ status: 'done' }),
    namespace: 'work',
    onSelectTask: () => undefined
  }))
  const timelineAt = panelHtml.indexOf('Review timeline')
  const findingsAt = panelHtml.indexOf('Review findings (')
  const qaAt = panelHtml.indexOf('QA results (')
  assert.ok(timelineAt > -1 && findingsAt > timelineAt && qaAt > findingsAt, 'timeline precedes the detailed findings and QA sections')
})

test('Memory first-open keeps the overview useful and Retry recovers options without leaving Memory', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/?tab=memory&workspaceId=workspace-a'
  })
  const globals = ['window', 'document', 'navigator', 'HTMLElement', 'Event', 'MouseEvent', 'fetch', 'IS_REACT_ACT_ENVIRONMENT'] as const
  const previous = Object.fromEntries(globals.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  let optionRequests = 0
  let resolveWorkspaceATree: ((response: Response) => void) | undefined
  const treeScopes: string[] = []
  const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  })
  Object.defineProperties(globalThis, {
    window: { configurable: true, writable: true, value: dom.window },
    document: { configurable: true, writable: true, value: dom.window.document },
    navigator: { configurable: true, writable: true, value: dom.window.navigator },
    HTMLElement: { configurable: true, writable: true, value: dom.window.HTMLElement },
    Event: { configurable: true, writable: true, value: dom.window.Event },
    MouseEvent: { configurable: true, writable: true, value: dom.window.MouseEvent },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, writable: true, value: true },
    fetch: { configurable: true, writable: true, value: async (input: string | URL | Request) => {
      const url = String(input)
      if (url.startsWith('/api/memory/stats')) {
        assert.equal(new URL(url, 'http://localhost').searchParams.has('workspaceId'), false)
        return response({ stats: { docs: { total: 7, byScope: { repo: 7 } }, lessons: { total: 1, byCategory: {} },
          topTopics: [{ topic: 'agent/codex-example-42', count: 2 }] } })
      }
      if (url.startsWith('/api/memory/recent-lessons')) {
        return response({ lessons: [{ id: 'lesson-a', title: 'Review the exact commit', category: 'QA_STRATEGY', insight: 'Record the verified commit.' }] })
      }
      if (url.startsWith('/api/workspaces')) return response({
        workspaces: [{ id: 'workspace-a', title: 'Workspace A' }, { id: 'workspace-b', title: 'Workspace B' }]
      })
      if (url.startsWith('/api/memory/tree')) {
        const requested = new URL(url, 'http://localhost').searchParams.get('workspaceId') || ''
        treeScopes.push(requested)
        if (requested === 'workspace-a') return new Promise<Response>(resolve => { resolveWorkspaceATree = resolve })
        return response({ workspaces: [{ id: 'workspace-b', title: 'Workspace B records', namespaces: [] }] })
      }
      if (url.startsWith('/api/memory/options')) {
        optionRequests += 1
        return optionRequests === 1
          ? response({ error: 'cold options unavailable' }, 503)
          : response({ scopes: ['repo'], agents: [], memoryTypes: [], topics: [], dayOptions: [7] })
      }
      throw new Error(`Unexpected request: ${url}`)
    } }
  })

  const container = dom.window.document.getElementById('root')!
  const root = createRoot(container)
  const click = async (label: string) => {
    const button = Array.from<HTMLButtonElement>(container.querySelectorAll('button')).find((element) => element.textContent === label)
    assert.ok(button, `expected ${label} button`)
    await act(async () => {
      button.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
      await Promise.resolve()
      await Promise.resolve()
    })
  }

  try {
    await act(async () => {
      root.render(React.createElement(MemoryTab, { namespace: 'work' }))
      await Promise.resolve()
      await Promise.resolve()
    })
    assert.match(container.textContent || '', /Memory Composition/)
    assert.match(container.textContent || '', /7/)
    assert.match(container.textContent || '', /Global memory overview/)
    assert.match(container.textContent || '', /QA strategy/)
    assert.match(container.textContent || '', /Codex agent 42/)
    assert.doesNotMatch(container.textContent || '', /QA_STRATEGY|agent\/codex-example-42|n\/a/)
    assert.equal(optionRequests, 0, 'first open does not wait for advisory filter discovery')

    await click('Browse')
    assert.equal(optionRequests, 1)
    assert.match(container.textContent || '', /Memory filter options could not be loaded/)
    assert.ok(Array.from<HTMLButtonElement>(container.querySelectorAll('button')).some((element) => element.textContent === 'Retry'))

    await click('Retry')
    assert.equal(optionRequests, 2)
    assert.doesNotMatch(container.textContent || '', /Memory filter options could not be loaded/)
    assert.match(container.textContent || '', /Workspace A/)
    assert.equal(dom.window.location.search, '?tab=memory&workspaceId=workspace-a', 'retry does not require top-level navigation or lose workspace scope')
    assert.deepEqual(treeScopes, ['workspace-a'])
    assert.ok(resolveWorkspaceATree)
    await act(async () => writeWorkspaceIdToUrl('workspace-b'))
    assert.deepEqual(treeScopes, ['workspace-a', 'workspace-b'])
    assert.match(container.textContent || '', /Workspace memory for Workspace B/)
    assert.match(container.textContent || '', /Workspace B records/)
    await act(async () => resolveWorkspaceATree!(response({
      workspaces: [{ id: 'workspace-a', title: 'Workspace A late records', namespaces: [] }]
    })))
    assert.doesNotMatch(container.textContent || '', /Workspace A late records/)
    assert.match(container.textContent || '', /Workspace B records/)
  } finally {
    await act(async () => root.unmount())
    for (const key of globals) {
      const descriptor = previous[key]
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete (globalThis as Record<string, unknown>)[key]
    }
    dom.window.close()
  }
})

test('Memory ignores an older namespace options response after navigation', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/?tab=memory' })
  const globals = ['window', 'document', 'navigator', 'HTMLElement', 'Event', 'MouseEvent', 'fetch', 'IS_REACT_ACT_ENVIRONMENT'] as const
  const previous = Object.fromEntries(globals.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  let resolveAlpha: ((response: Response) => void) | undefined
  let resolveBeta: ((response: Response) => void) | undefined
  const response = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } })
  Object.defineProperties(globalThis, {
    window: { configurable: true, writable: true, value: dom.window },
    document: { configurable: true, writable: true, value: dom.window.document },
    navigator: { configurable: true, writable: true, value: dom.window.navigator },
    HTMLElement: { configurable: true, writable: true, value: dom.window.HTMLElement },
    Event: { configurable: true, writable: true, value: dom.window.Event },
    MouseEvent: { configurable: true, writable: true, value: dom.window.MouseEvent },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, writable: true, value: true },
    fetch: { configurable: true, writable: true, value: (input: string | URL | Request) => {
      const url = String(input)
      if (url.startsWith('/api/memory/options?namespace=alpha')) return new Promise<Response>((resolve) => { resolveAlpha = resolve })
      if (url.startsWith('/api/memory/options?namespace=beta')) return new Promise<Response>((resolve) => { resolveBeta = resolve })
      if (url.startsWith('/api/memory/stats')) return Promise.resolve(response({ stats: { docs: { total: 0, byScope: {} }, lessons: { total: 0, byCategory: {} }, topTopics: [] } }))
      if (url.startsWith('/api/memory/recent-lessons')) return Promise.resolve(response({ lessons: [] }))
      if (url.startsWith('/api/workspaces')) return Promise.resolve(response({ workspaces: [] }))
      if (url.startsWith('/api/memory/tree')) return Promise.resolve(response({ workspaces: [] }))
      throw new Error(`Unexpected request: ${url}`)
    } }
  })
  const container = dom.window.document.getElementById('root')!
  const root = createRoot(container)
  try {
    await act(async () => {
      root.render(React.createElement(MemoryTab, { namespace: 'alpha' }))
      await Promise.resolve()
    })
    await act(async () => {
      Array.from<HTMLButtonElement>(container.querySelectorAll('button')).find((element) => element.textContent === 'Search')!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
      await Promise.resolve()
    })
    assert.ok(resolveAlpha, 'alpha options request started')
    await act(async () => {
      root.render(React.createElement(MemoryTab, { namespace: 'beta' }))
      await Promise.resolve()
    })
    assert.ok(resolveBeta, 'beta options request started')
    await act(async () => {
      resolveBeta!(response({ scopes: ['beta-scope'], agents: [], memoryTypes: [], topics: [], dayOptions: [7] }))
      await Promise.resolve()
      resolveAlpha!(response({ scopes: ['alpha-scope'], agents: [], memoryTypes: [], topics: [], dayOptions: [7] }))
      await Promise.resolve()
      await Promise.resolve()
    })
    assert.match(container.textContent || '', /beta-scope/)
    assert.doesNotMatch(container.textContent || '', /alpha-scope/)
  } finally {
    await act(async () => root.unmount())
    for (const key of globals) {
      const descriptor = previous[key]
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete (globalThis as Record<string, unknown>)[key]
    }
    dom.window.close()
  }
})


test('task release explanation distinguishes backlog, explicit hold and named release gates', () => {
  const render = (releaseId: string | null, releaseExecution: string, executionMode = 'planning_only', available = true) => {
    const html = renderToStaticMarkup(React.createElement(TaskInspectorPanel, {
      task: task({ releaseId, releaseExecution } as Partial<TaskNode>), namespace: 'work',
      releases: releaseId && available ? [{ id: releaseId, name: 'Named release', rank: 1, state: 'planned', revision: 1, executionMode }] : []
    }))
    return new JSDOM(html).window.document
  }
  for (const setting of ['inherit', 'allow_early']) {
    const doc = render(null, setting)
    assert.match(doc.body.textContent!, /Backlog \(Unscheduled\)/)
    assert.match(doc.querySelector('.task-dispatch-eligibility-note')!.textContent!, /No release hold/)
    assert.doesNotMatch(doc.querySelector('.task-dispatch-eligibility-note')!.textContent!, /planning-only|Eligible for dispatch/)
  }
  assert.match(render(null, 'hold').querySelector('.task-dispatch-eligibility-note')!.textContent!, /Held.*explicitly held/)
  assert.match(render('rel-1', 'inherit').querySelector('.task-dispatch-eligibility-note')!.textContent!, /Held.*planning-only/)
  assert.match(render('rel-1', 'inherit', 'selective').querySelector('.task-dispatch-eligibility-note')!.textContent!, /Held.*selective/)
  assert.match(render('rel-1', 'allow_early', 'selective').querySelector('.task-dispatch-eligibility-note')!.textContent!, /No release hold/)
  assert.match(render('rel-1', 'hold', 'open').querySelector('.task-dispatch-eligibility-note')!.textContent!, /Held/)
  assert.match(render('rel-1', 'hold', 'open', false).querySelector('.task-dispatch-eligibility-note')!.textContent!, /Held.*explicitly held/)
  const missing = render('rel-1', 'inherit', 'open', false)
  assert.doesNotMatch(missing.body.textContent!, /Backlog \(Unscheduled\)/)
  assert.match(missing.querySelector('.task-dispatch-eligibility-note')!.textContent!, /Unavailable.*release details/)
})
