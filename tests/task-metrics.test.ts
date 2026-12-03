import assert from 'node:assert/strict'
import test from 'node:test'
import { executableLeaves, hasRecordedDeliveryProof, observedExecutionState, projectTaskSnapshot, projectTaskEventMetrics, type MetricEvent, type MetricTask } from '../src/core/task-metrics.js'
import { readInProgressExecutionSummary } from '../src/core/task-execution-tracking.js'
import { releaseDeliveryState } from '../src/core/delivery-guards.js'
import { calculateLeafProgress } from '../web/src/tasks/releaseHelpers.js'

const now = Date.parse('2026-10-07T12:00:00.000Z')
const iso = (offset: number) => new Date(now + offset).toISOString()
const task = (id: string, status = 'in_progress', execution?: Record<string, unknown>): MetricTask => ({
  id, status, createdAt: iso(-10 * 86400000), metadata: execution ? { execution } : undefined
})

test('fresh, ageing and unknown implementation/review/QA claims use the runtime freshness boundary, not updatedAt', () => {
  for (const status of ['in_progress', 'review_in_progress', 'qa_in_progress']) {
    const claimed = task(status, status, { inProgressSince: iso(-180000), lastTransition: { to: status, at: iso(-180000) }, lastActivityAt: iso(-89999) })
    assert.equal(observedExecutionState(claimed, 90000, now), 'executing')
    claimed.metadata!.execution = { ...claimed.metadata!.execution as object, lastActivityAt: iso(-90000) }
    assert.equal(observedExecutionState(claimed, 90000, now), 'stalled')
    assert.equal(observedExecutionState(claimed, 120000, now), 'executing', 'workspace window remains authoritative')
    assert.equal(observedExecutionState(task('legacy', status), 90000, now), 'unobserved')
    const awaiting = task('new', status, { inProgressSince: iso(-1000), lastTransition: { to: status, at: iso(-1000) } })
    assert.equal(observedExecutionState(awaiting, 90000, now), 'awaiting_evidence')
  }
  const original = task('original', 'in_progress', { inProgressSince: iso(-180000), firstWorkEvidenceAt: iso(-5000) })
  assert.equal(observedExecutionState(original, 90000, now), readInProgressExecutionSummary({ status: 'in_progress', metadata: original.metadata }, 90000, now)?.classification === 'active_working' ? 'executing' : 'stalled')
  for (const status of ['review_in_progress', 'qa_in_progress']) {
    const oldEvidence = task('previous-stage', status, { inProgressSince: iso(-50000), firstWorkEvidenceAt: iso(-2000), lastActivityAt: iso(-2000), lastTransition: { to: status, at: iso(-1000) } })
    assert.equal(observedExecutionState(oldEvidence, 90000, now), 'awaiting_evidence', 'previous stage ping cannot attest the new claim')
    oldEvidence.metadata!.execution = { ...oldEvidence.metadata!.execution as object, lastTransition: { to: 'ready_for_qa', at: iso(-1000) } }
    assert.equal(observedExecutionState(oldEvidence, 90000, now), 'unobserved', 'wrong-stage transition is not a claim timestamp')
  }
  assert.equal(observedExecutionState(task('queued', 'ready'), 90000, now), undefined)
})

// The done row is derived through the real close transition: the close requires the held lane and
// then releases it, so a genuine delivery never keeps integrationLane on done (task a20748ea).
function delivered(): MetricTask {
  const commit = 'a'.repeat(40)
  const target = 'b'.repeat(40)
  const tested = {
    acceptedCandidate: { commit, qaResultId: 'qa-pass' }, evidence: { commit },
    integrationLane: { holderAgentId: 'lead', claimedBy: 'lead', candidateCommit: commit, claimedAt: iso(0) },
    deliveryReceipt: { candidate: { commit, qaResultId: 'qa-pass' }, integration: { targetRef: 'main', targetCommit: target, method: 'ancestor' },
      push: { state: 'verified', remote: 'origin', ref: 'main', oid: target }, ci: { state: 'passed', runRefs: ['ci/1'], commit: target },
      cleanup: { state: 'no_worktree', reason: 'artifact-only', approvedBy: 'lead' } }
  }
  return { id: 'proven', status: 'done', metadata: releaseDeliveryState(tested, 'tested', 'done') }
}

test('delivery proof requires a candidate-bound complete receipt; legacy done and tested remain distinct', () => {
  assert.equal(delivered().metadata?.integrationLane, undefined, 'the close released the lane, so another tested task can claim it')
  assert.equal(hasRecordedDeliveryProof(delivered()), true, 'a genuine close still counts after its lane is released')
  for (const mutate of [
    (t: MetricTask) => { t.status = 'tested' },
    (t: MetricTask) => { t.metadata!.acceptedCandidate = { commit: 'c'.repeat(40), qaResultId: 'qa-pass' } },
    (t: MetricTask) => { delete t.metadata!.acceptedCandidate },
    (t: MetricTask) => { (t.metadata!.deliveryReceipt as Record<string, unknown>).candidate = { commit: 'a'.repeat(40), qaResultId: 'qa-other' } },
    (t: MetricTask) => { t.metadata!.evidence = { commit: 'c'.repeat(40) } },
    (t: MetricTask) => { delete t.metadata!.deliveryReceipt },
    (t: MetricTask) => { (t.metadata!.deliveryReceipt as Record<string, unknown>).ci = { state: 'passed', runRefs: [] } },
    (t: MetricTask) => { t.metadata!.deliveryPolicy = { requires: ['push', 'ci', 'deploy'] } },
    (t: MetricTask) => { (t.metadata!.deliveryReceipt as Record<string, unknown>).push = { state: 'verified', remote: 'origin', ref: 'main', oid: 'c'.repeat(40) } }
  ]) { const entry = delivered(); mutate(entry); assert.equal(hasRecordedDeliveryProof(entry), false) }
  const tasks = [delivered(), task('legacy', 'done'), task('accepted', 'tested'), { ...task('container', 'done'), metadata: { isSummaryTask: true } }, task('cancelled', 'cancelled')]
  const result = projectTaskSnapshot(tasks, 90000, now)
  assert.equal(result.leafTotal, 3)
  assert.equal(result.deliveryProven, 1)
  assert.equal(result.recordedComplete, 2)
  assert.equal(result.deliveryUnverified, 1)
  assert.equal(result.tested, 1)
  assert.equal(result.asOf, iso(0))
  assert.equal(tasks[1].status, 'done', 'projection never rewrites historical done')
})

test('leaf denominator excludes nested containers, self references and cancelled leaves consistently with Releases', () => {
  const tasks = [
    { ...task('root', 'done'), metadata: { isSummaryTask: true } },
    { ...task('mid', 'done'), metadata: { parentTaskId: 'root' } },
    { ...task('leaf', 'done'), metadata: { parentTaskId: 'mid' } },
    { ...task('self', 'tested'), metadata: { summaryTaskId: 'self' } },
    { ...task('cancelled', 'cancelled'), metadata: { parentTaskId: 'mid' } },
    task('ready', 'ready')
  ]
  assert.deepEqual(executableLeaves(tasks).map(t => t.id), ['leaf', 'self', 'ready'])
  const hierarchy = tasks.map(t => ({ ...t, title: t.id, parentTaskId: t.metadata?.parentTaskId as string | undefined, summaryTaskId: t.metadata?.summaryTaskId as string | undefined, isSummaryTask: t.metadata?.isSummaryTask === true }))
  assert.deepEqual(calculateLeafProgress(hierarchy), { total: 3, done: 1, percentage: 33 })
  const metrics = projectTaskSnapshot([task('fresh', 'in_progress', { inProgressSince: iso(-60000), lastActivityAt: iso(-1000) }), task('stale', 'qa_in_progress', { lastTransition: { to: 'qa_in_progress', at: iso(-180000) }, lastActivityAt: iso(-120000) }), task('unknown'), ...tasks], 90000, now)
  assert.deepEqual([metrics.executing, metrics.stalled, metrics.unobserved], [1, 1, 1])
})

let sequence = 0
const event = (id: string, offset: number, from?: string, to?: string): MetricEvent => ({ id: ++sequence, taskId: id,
  eventType: from ? 'task_updated' : 'task_created', createdAt: iso(offset), payload: { status: from ? { from, to } : 'ready' } })

test('7-day event metrics include rework in cycles, use first exits and exclude incomplete and out-of-window origins', () => {
  const created = -10 * 86400000
  const tasks = ['a', 'b', 'partial', 'old'].map(id => task(id, 'done'))
  const events = [
    event('a', created), event('a', -10800000, 'ready', 'in_progress'), event('a', -8000000, 'ready_for_review', 'review_in_progress'), event('a', -7000000, 'review_in_progress', 'changes_required'),
    event('a', -6000000, 'changes_required', 'review_in_progress'), event('a', -5000000, 'review_in_progress', 'ready_for_qa'), event('a', -4000000, 'ready_for_qa', 'qa_in_progress'), event('a', -3600000, 'qa_in_progress', 'done'),
    event('b', created), event('b', -14400000, 'ready', 'in_progress'), event('b', -6000000, 'ready_for_review', 'review_in_progress'), event('b', -5000000, 'review_in_progress', 'ready_for_qa'), event('b', -4000000, 'ready_for_qa', 'qa_in_progress'), event('b', -3600000, 'qa_in_progress', 'qa_failed'), event('b', -1000000, 'qa_failed', 'qa_in_progress'), event('b', 0, 'qa_in_progress', 'done'),
    event('partial', -7200000, 'ready', 'in_progress'), event('partial', -3600000, 'qa_in_progress', 'done'),
    event('old', created), event('old', -9 * 86400000, 'ready', 'review_in_progress'), event('old', -8 * 86400000, 'review_in_progress', 'changes_required'), event('old', -5000, 'changes_required', 'review_in_progress'), event('old', -1000, 'review_in_progress', 'ready_for_qa'),
    event('unrelated', -1000, 'review_in_progress', 'changes_required'),
    { ...event('a', -1, 'ready', 'in_progress'), eventType: 'scheduler_metadata' }
  ]
  const metrics = projectTaskEventMetrics(tasks, events, now)
  assert.deepEqual(metrics.cycle, { sample: 2, excluded: 1, medianMs: 10800000, p90Ms: 14400000 })
  assert.deepEqual(metrics.review, { passed: 2, sample: 3, excluded: 0, percent: 67 })
  assert.deepEqual(metrics.qa, { passed: 1, sample: 2, excluded: 1, percent: 50 })
  assert.equal(metrics.windowStart, iso(-7 * 86400000))
  const missing = projectTaskEventMetrics(tasks, [], now)
  assert.equal(missing.review.percent, undefined)
  assert.equal(missing.cycle.medianMs, undefined, 'missing telemetry is unavailable, never zero duration')
})

test('first-pass samples use the first exit in the window and its own cycle entry', () => {
  const day = 86400000
  for (const [stage, pass, fail] of [
    ['review_in_progress', 'ready_for_qa', 'changes_required'],
    ['qa_in_progress', 'tested', 'qa_failed']
  ]) {
    const rows = [
      event('retry', -10 * day),
      event('retry', -9 * day, 'ready', stage),
      event('retry', -8 * day, stage, fail),
      event('retry', -2 * day, fail, stage),
      event('retry', -day, stage, pass)
    ]
    const key = stage === 'review_in_progress' ? 'review' : 'qa'
    assert.deepEqual(projectTaskEventMetrics([task('retry')], rows, now)[key],
      { passed: 1, sample: 1, excluded: 0, percent: 100 })
    const missingEntry = rows.filter(row => row.createdAt !== iso(-2 * day))
    assert.deepEqual(projectTaskEventMetrics([task('retry')], missingEntry, now)[key],
      { passed: 0, sample: 0, excluded: 1, percent: undefined }, 'an old completed cycle cannot supply the new entry')
    rows[4] = event('retry', -day, stage, fail)
    rows.push(event('retry', -1000, fail, stage), event('retry', 0, stage, pass))
    assert.deepEqual(projectTaskEventMetrics([task('retry')], rows, now)[key],
      { passed: 0, sample: 1, excluded: 0, percent: 0 }, 'later success does not replace the first in-window failure')
  }
})
