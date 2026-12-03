import assert from 'node:assert/strict'
import test from 'node:test'
import type { ReviewFinding, TaskNode } from '../web/src/types.js'
import type { ReleaseSummary } from '../web/src/tasks/releaseHelpers.js'
import {
  overviewReleaseOptions,
  releaseScopeLabel,
  releaseScopeTaskIds,
  resolveOverviewReleaseScope,
  scopedFindingCount
} from '../web/src/workspaces/releaseScope.js'
import { projectFlowKpis } from '../src/core/task-metrics.js'

const releases: ReleaseSummary[] = [
  { id: 'r2', name: '1.0', rank: 2, state: 'planned', revision: 1 },
  { id: 'r1', name: '0.5', rank: 1, state: 'active', revision: 1 },
  { id: 'r3', name: '0.4', rank: 0, state: 'cancelled', revision: 1 }
]

function task(id: string, status: TaskNode['status'], extra: Partial<TaskNode> = {}): TaskNode {
  return {
    id, listId: 'work::workspace-a', title: id, status, priority: 2, complexity: 1,
    createdAt: '2026-01-01', updatedAt: '2026-01-01', dependsOn: [], blockedBy: [], isReady: false, ...extra
  }
}

test('scope resolution: URL, then remembered, then the single active release', () => {
  assert.deepEqual(resolveOverviewReleaseScope({ urlValue: 'r2', rememberedValue: 'backlog', releases }), { kind: 'release', releaseId: 'r2' })
  assert.deepEqual(resolveOverviewReleaseScope({ urlValue: null, rememberedValue: 'backlog', releases }), { kind: 'backlog' })
  assert.deepEqual(resolveOverviewReleaseScope({ urlValue: null, rememberedValue: 'all', releases }), { kind: 'all' })
  assert.deepEqual(resolveOverviewReleaseScope({ urlValue: 'foreign', rememberedValue: 'removed', releases }), { kind: 'release', releaseId: 'r1' },
    'unknown ids are skipped, not turned into All')
  assert.deepEqual(resolveOverviewReleaseScope({ urlValue: null, rememberedValue: null, releases: releases.filter((release) => release.state !== 'active') }), { kind: 'all' })
  const twoActive = [...releases, { id: 'r4', name: '0.6', rank: 3, state: 'active' as const, revision: 1 }]
  assert.deepEqual(resolveOverviewReleaseScope({ urlValue: null, rememberedValue: null, releases: twoActive }), { kind: 'all' },
    'more than one active release is ambiguous')
})

test('selector options follow rank and show a cancelled release only while it is selected', () => {
  assert.deepEqual(overviewReleaseOptions(releases, { kind: 'all' }).map((release) => release.id), ['r1', 'r2'])
  assert.deepEqual(overviewReleaseOptions(releases, { kind: 'release', releaseId: 'r3' }).map((release) => release.id), ['r3', 'r1', 'r2'])
  assert.equal(releaseScopeLabel({ kind: 'release', releaseId: 'r1' }, releases), '0.5')
  assert.equal(releaseScopeLabel({ kind: 'backlog' }, releases), 'Unassigned to a release')
})

test('scope membership is inherited from the root task and counts match the workspace KPI groupings', () => {
  const tasks = [
    task('root', 'in_progress', { releaseId: 'r1', metadata: { isSummaryTask: true } }),
    task('child', 'blocked', { metadata: { parentTaskId: 'root' } }),
    task('review', 'review_in_progress', { releaseId: 'r1' }),
    task('other', 'blocked', { releaseId: 'r2' }),
    task('loose', 'ready')
  ]
  assert.equal(releaseScopeTaskIds(tasks, { kind: 'all' }), null)
  const ids = releaseScopeTaskIds(tasks, { kind: 'release', releaseId: 'r1' })!
  assert.deepEqual([...ids].sort(), ['child', 'review', 'root'])
  assert.deepEqual([...releaseScopeTaskIds(tasks, { kind: 'backlog' })!], ['loose'])
  // The Overview tiles count executable leaves (task 07705243): the summary root is a container.
  const flow = projectFlowKpis(tasks, ids)
  assert.deepEqual({ tasks: flow.leafTotal, reviewQa: flow.reviewQa, blocked: flow.blocked }, { tasks: 2, reviewQa: 1, blocked: 1 })
})

test('scoped finding count is a lower bound when the workspace finding list was truncated', () => {
  const finding = (taskId: string) => ({ id: taskId, taskId }) as ReviewFinding
  const findings = [finding('a'), finding('b'), finding('c')]
  assert.deepEqual(scopedFindingCount(findings, new Set(['a', 'c']), 3), { count: 2, lowerBound: false })
  assert.deepEqual(scopedFindingCount(findings, new Set(['a']), 60), { count: 1, lowerBound: true })
})
