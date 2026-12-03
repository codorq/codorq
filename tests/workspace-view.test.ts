import test from 'node:test'
import assert from 'node:assert/strict'
import { summarizeReviewFinding, summarizeQaResult } from '../src/core/workspace-view.js'
import type { TaskRecord } from '../src/core/service.js'
import type { ReviewFindingRecord, QaResultRecord } from '../src/core/findings.js'

const task = (id: string, title: string) => ({ id, title }) as TaskRecord
const displayRefOf = (t: TaskRecord) => ({ displayRef: `parent > ${t.title} (${t.id})` })

const finding = (over: Partial<ReviewFindingRecord> = {}): ReviewFindingRecord => ({
  id: 'f1',
  workspaceId: 'ws',
  taskId: 't1',
  authorAgentId: 'cl-1',
  severity: 'high',
  category: 'bug',
  title: 'Null deref in handler',
  detail: 'detail',
  status: 'open',
  createdAt: '2026-06-05T00:00:00.000Z',
  updatedAt: '2026-06-05T01:00:00.000Z',
  ...over
})

const qa = (over: Partial<QaResultRecord> = {}): QaResultRecord => ({
  id: 'q1',
  workspaceId: 'ws',
  taskId: 't1',
  agentId: 'cl-2',
  outcome: 'pass',
  executedChecks: ['typecheck', 'tests'],
  createdAt: '2026-06-05T02:00:00.000Z',
  ...over
})

test('summarizeReviewFinding maps fields and resolves task title/displayRef when the task is known', () => {
  const taskById = new Map<string, TaskRecord>([['t1', task('t1', 'Fix handler')]])
  const item = summarizeReviewFinding(finding(), taskById, displayRefOf)
  assert.deepEqual(item, {
    id: 'f1',
    taskId: 't1',
    taskTitle: 'Fix handler',
    taskDisplayRef: 'parent > Fix handler (t1)',
    severity: 'high',
    category: 'bug',
    status: 'open',
    title: 'Null deref in handler',
    authorAgentId: 'cl-1',
    updatedAt: '2026-06-05T01:00:00.000Z'
  })
})

test('summarizeReviewFinding leaves task title/displayRef undefined when the task is unknown', () => {
  const item = summarizeReviewFinding(finding({ taskId: 'missing' }), new Map(), displayRefOf)
  assert.equal(item.taskTitle, undefined)
  assert.equal(item.taskDisplayRef, undefined)
  assert.equal(item.taskId, 'missing')
})

test('summarizeQaResult maps outcome and check counts (failingChecks defaults to 0)', () => {
  const taskById = new Map<string, TaskRecord>([['t1', task('t1', 'Fix handler')]])
  const passItem = summarizeQaResult(qa(), taskById, displayRefOf)
  assert.deepEqual(passItem, {
    id: 'q1',
    taskId: 't1',
    taskTitle: 'Fix handler',
    taskDisplayRef: 'parent > Fix handler (t1)',
    agentId: 'cl-2',
    outcome: 'pass',
    createdAt: '2026-06-05T02:00:00.000Z',
    executedChecksCount: 2,
    failingChecksCount: 0
  })

  const failItem = summarizeQaResult(
    qa({ outcome: 'fail', executedChecks: ['a', 'b', 'c'], failingChecks: ['b'] }),
    taskById,
    displayRefOf
  )
  assert.equal(failItem.outcome, 'fail')
  assert.equal(failItem.executedChecksCount, 3)
  assert.equal(failItem.failingChecksCount, 1)
})
