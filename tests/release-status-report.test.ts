import assert from 'node:assert/strict'
import test from 'node:test'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { projectReleaseReport } from '../web/src/cockpit/release-report-model.js'
import { ReleaseReport } from '../web/src/cockpit/release-status-report.js'
import type { TaskNode, WorkspaceRecord } from '../web/src/types.js'

const task = (id: string, status: TaskNode['status'], metadata: Record<string, unknown> = {}): TaskNode => ({
  id, title: `Task ${id}`, listId: 'work::workspace-a', status, priority: 1, complexity: 1,
  createdAt: '2026-10-11T00:00:00Z', updatedAt: '2026-10-11T00:00:00Z',
  metadata, isReady: status === 'ready', dependsOn: [], blockedBy: []
})
const workspace = (id: string, status: WorkspaceRecord['status']): WorkspaceRecord => ({
  id, title: `Workspace ${id}`, namespace: 'work', paths: [], status, leadState: 'locked',
  createdAt: '2026-10-11T00:00:00Z', updatedAt: '2026-10-11T00:00:00Z', metadata: { checkpoint: 'PAUSED.md', historicalPause: true }
})
const options = { namespace: 'work', workspaceIds: new Set(['a']) }

test('release report finds leaves before release filtering, deduplicates portfolio graphs and preserves legacy done', () => {
  const parent = task('parent', 'blocked')
  const moved = task('moved', 'ready', { parentTaskId: 'parent' })
  const tasks = [parent, moved, task('legacy', 'done'), task('qa', 'tested'), task('cancelled', 'cancelled')]
  const model = projectReleaseReport([...tasks, moved], { ...options, taskIds: new Set(['parent', 'legacy', 'qa', 'cancelled']) })
  assert.equal(model.total, 2)
  assert.equal(model.containers, 1)
  assert.equal(model.done, 1)
  assert.equal(model.tested, 1)
  assert.equal(model.completeDeliveryReceipts, 0)
  assert.equal(model.deploymentReceipts, 0)
  assert.equal(model.lanes.flatMap(lane => lane.rows).length, 0)
})

test('role lanes use actual states, release eligibility and current agent names, with real pause/drain holds only', () => {
  const readyHeld = Object.assign(task('release-held', 'ready'), { releaseDispatch: { eligible: false } })
  const tasks = [task('dev', 'in_progress', { assignedAgentId: 'agent', assignedDisplayName: 'Old label' }), task('review-active', 'review_in_progress'),
    task('qa-active', 'qa_in_progress'), task('review', 'ready_for_review'), task('qa', 'ready_for_qa'),
    task('ready', 'ready'), task('gate', 'ready', { executionReady: false }), readyHeld,
    task('changes', 'changes_required'), task('failure', 'qa_failed'), task('planned', 'draft'), task('blocked', 'blocked')]
  const model = projectReleaseReport(tasks, { ...options, agents: [{ id: 'agent', displayName: 'Theta' }],
    workspaces: [workspace('a', 'active'), workspace('b', 'paused')] })
  assert.deepEqual(model.lanes.map(lane => lane.rows.length), [3, 1, 1, 1, 2, 4])
  assert.equal(model.lanes[0].rows.find(row => row.task.id === 'dev')?.agent, 'Theta')
  assert.equal(projectReleaseReport([task('former', 'in_progress', { assignedAgentId: 'retired-agent', assignedDisplayName: 'Recorded former assignee' })], options).lanes[0].rows[0].agent, 'Recorded former assignee')
  assert.equal(model.lanes[2].rows[0].agent, 'Unassigned')
  assert.equal(projectReleaseReport([task('assigned-qa', 'ready_for_qa', { assignedAgentId: 'agent' })], options).lanes[2].rows[0].next, 'Begin candidate validation')
  assert.equal(projectReleaseReport([task('approved-hold', 'ready', { executionReady: false, planStatus: 'approved' })], options).lanes[5].rows[0].next, 'Lead to resolve the execution hold')
  assert.equal(model.holds.length, 0, 'historical checkpoint is never an active workspace pause')
  for (const status of ['paused', 'draining'] as const) assert.equal(projectReleaseReport(tasks, {
    ...options, workspaces: [workspace('a', status)] }).holds[0].status, status)
})

test('delivery report fails closed on mismatched receipts and never infers a current deployed version', () => {
  const commit = 'a'.repeat(40), target = 'b'.repeat(40)
  const complete = task('delivered', 'done', {
    acceptedCandidate: { commit, qaResultId: 'qa-pass' }, evidence: { commit }, integrationLane: { owner: 'lead' },
    deliveryReceipt: { candidate: { commit, qaResultId: 'qa-pass' },
      integration: { targetRef: 'main', targetCommit: target, method: 'ancestor' },
      push: { state: 'verified', remote: 'origin', ref: 'main', oid: target },
      ci: { state: 'passed', commit: target, runRefs: ['build-1'] },
      deploy: { state: 'verified', target: 'owned', commit: target },
      cleanup: { state: 'no_worktree', reason: 'artifact-only', approvedBy: 'lead' } }
  })
  const model = projectReleaseReport([complete], options)
  assert.equal(model.completeDeliveryReceipts, 1)
  assert.equal(model.deploymentReceipts, 1)
  const wrong = structuredClone(complete)
  ;(wrong.metadata!.deliveryReceipt as { candidate: { qaResultId: string } }).candidate.qaResultId = 'other'
  assert.equal(projectReleaseReport([wrong], options).completeDeliveryReceipts, 0)
  const markup = renderToStaticMarkup(React.createElement(ReleaseReport, { model, state: 'ready', scopeLabel: 'Owned',
    onRetry() {}, taskLink: id => ({ href: `#tasks/${id}`, onClick() {} }) }))
  assert.match(markup, /Current main and live version need fresh verification/)
})

test('compact report bounds every lane, full report expands lists, and unavailable states never invent zero counts', () => {
  const model = projectReleaseReport(Array.from({ length: 8 }, (_, n) => task(String(n), 'ready_for_qa')), options)
  const props = { model, state: 'ready' as const, scopeLabel: 'Owned', onRetry() {}, taskLink: (id: string) => ({ href: `#tasks/${id}`, onClick() {} }) }
  const compact = renderToStaticMarkup(React.createElement(ReleaseReport, props))
  assert.match(compact, /Ready for QA.*\(8\)/s)
  assert.equal((compact.match(/href="#tasks\//g) || []).length, 1)
  const full = renderToStaticMarkup(React.createElement(ReleaseReport, { ...props, full: true }))
  assert.equal((full.match(/href="#tasks\//g) || []).length, 8)
  assert.match(full, /<details><summary>Ready for QA \(8\)/)
  const loading = renderToStaticMarkup(React.createElement(ReleaseReport, { ...props, model: undefined, state: 'loading' }))
  assert.match(loading, /Loading release status/)
  assert.doesNotMatch(loading, /0 done|0 executable/)
  const stale = renderToStaticMarkup(React.createElement(ReleaseReport, { ...props, state: 'stale', error: 'Graph unavailable' }))
  assert.match(stale, /Last successful delivery and hold data shown.*Graph unavailable/s)
  assert.equal((stale.match(/href="#tasks\//g) || []).length, 1)
})

test('tested integration evidence is separate from complete delivery and unknown historical completion', () => {
  const candidate = 'c'.repeat(40), target = 'd'.repeat(40)
  const accepted = { acceptedCandidate: { commit: candidate, qaResultId: 'accepted-qa' }, evidence: { commit: candidate } }
  const integrated = task('integrated', 'tested', { ...accepted, deliveryReceipt: {
    candidate: { commit: candidate, qaResultId: 'accepted-qa' }, integration: { targetRef: 'main', targetCommit: target, method: 'ancestor' }
  } })
  const sourceIntegrated = task('source', 'tested', { ...accepted, sourceIntegration: {
    candidateCommit: candidate, qaResultId: 'accepted-qa', targetRef: 'refs/heads/main', targetCommit: target, integratedCommit: candidate,
    method: 'ancestor', verifiedBy: 'lead', verifiedAt: '2026-10-11T11:00:00Z'
  } })
  const unverified = task('unknown', 'tested', accepted)
  const model = projectReleaseReport([integrated, sourceIntegrated, unverified, task('old-done', 'done')], options)
  assert.equal(model.tested, 3)
  assert.equal(model.deliveryEvidence.integrated.length, 2)
  assert.equal(model.deliveryEvidence.recordedMainInclusions, 2)
  assert.equal(model.completeDeliveryReceipts, 0)
  assert.equal(model.deliveryEvidence.integrationUnverified.length, 1)
  assert.equal(model.deliveryEvidence.historicalUnverified.length, 1)
  assert.deepEqual(model.deliveryEvidence.historicalUnverified[0].remaining, ['completion policy and delivery evidence'], 'old history does not invent a Git delivery policy')
  assert.deepEqual(model.deliveryEvidence.integrated.map(row => row.remaining), [['push', 'CI', 'cleanup'], ['push', 'CI', 'cleanup']])
  const markup = renderToStaticMarkup(React.createElement(ReleaseReport, { model, state: 'ready', scopeLabel: 'Owned', full: true,
    onRetry() {}, taskLink: id => ({ href: `#tasks/${id}`, onClick() {} }) }))
  assert.match(markup, /2 integrated, awaiting remaining gates/)
  assert.match(markup, /0 complete delivery receipts/)
  assert.match(markup, /does not prove the source is absent from main/)
  assert.match(markup, /Remaining: push, CI, cleanup/)
  assert.match(markup, /historical completion records without complete delivery proof/)
})

test('integration projection rejects wrong candidate, QA, target, mapping and unstamped source records', () => {
  const candidate = 'c'.repeat(40), target = 'd'.repeat(40)
  const base = task('tested', 'tested', {
    acceptedCandidate: { commit: candidate, qaResultId: 'qa' }, evidence: { commit: candidate },
    deliveryReceipt: { candidate: { commit: candidate, qaResultId: 'qa' }, integration: { targetRef: 'main', targetCommit: target, method: 'ancestor' } }
  })
  for (const mutate of [
    (metadata: any) => { metadata.evidence.commit = 'e'.repeat(40) },
    (metadata: any) => { metadata.deliveryReceipt.candidate.qaResultId = 'other-qa' },
    (metadata: any) => { metadata.deliveryReceipt.candidate.commit = candidate.slice(0, 7) },
    (metadata: any) => { metadata.deliveryReceipt.integration.targetRef = 'refs/heads/other' },
    (metadata: any) => { metadata.deliveryReceipt.integration.method = 'mapped_cherry_pick'; metadata.deliveryReceipt.integration.mapping = { candidateCommit: candidate, integrationCommit: target } }
  ]) {
    const changed = structuredClone(base)
    mutate(changed.metadata)
    const model = projectReleaseReport([changed], options)
    assert.equal(model.deliveryEvidence.integrated.length, 0)
    assert.equal(model.completeDeliveryReceipts, 0)
  }
  const source = structuredClone(base)
  source.metadata!.deliveryReceipt = undefined
  source.metadata!.sourceIntegration = { candidateCommit: candidate, qaResultId: 'qa', targetRef: 'main', targetCommit: target, integratedCommit: candidate, method: 'ancestor' }
  assert.equal(projectReleaseReport([source], options).deliveryEvidence.integrated.length, 0)
  source.metadata!.sourceIntegration = { candidateCommit: candidate, qaResultId: 'qa', targetRef: 'main', targetCommit: target,
    integratedCommit: 'e'.repeat(40), method: 'mapped_cherry_pick', verifiedBy: 'lead', verifiedAt: '2026-10-11T11:00:00Z',
    mapping: { candidateCommit: candidate, integrationCommit: target } }
  assert.equal(projectReleaseReport([source], options).deliveryEvidence.integrated.length, 0, 'mapped receipt must identify the same integrated commit')
})

test('remaining gates follow the stored policy and bound proof; source inclusion alone cannot close delivery', () => {
  const candidate = 'c'.repeat(40), target = 'd'.repeat(40)
  const base = task('tested', 'tested', {
    acceptedCandidate: { commit: candidate, qaResultId: 'qa' }, evidence: { commit: candidate }, integrationLane: { owner: 'lead' },
    deliveryPolicy: { targetRef: 'main', requires: [] },
    deliveryReceipt: { candidate: { commit: candidate, qaResultId: 'qa' }, integration: { targetRef: 'main', targetCommit: target, method: 'ancestor' },
      cleanup: { state: 'no_worktree', reason: 'No owned worktree', approvedBy: 'lead' } }
  })
  const local = projectReleaseReport([base], options)
  assert.deepEqual(local.deliveryEvidence.integrated[0].remaining, ['lead closure'])
  assert.equal(local.completeDeliveryReceipts, 0, 'tested never becomes complete just because the component receipts exist')
  base.metadata!.deliveryPolicy = { requires: ['push', 'ci', 'deploy', 'package'] }
  const receipt = base.metadata!.deliveryReceipt as any
  receipt.push = { state: 'verified', remote: 'origin', ref: 'main', oid: target }
  receipt.ci = { state: 'passed', commit: 'e'.repeat(40), runRefs: ['ci-1'] }
  receipt.deploy = { state: 'verified', target: 'staging', commit: target }
  assert.deepEqual(projectReleaseReport([base], options).deliveryEvidence.integrated[0].remaining, ['CI', 'package'])
  receipt.ci.commit = target
  receipt.package = { state: 'verified', version: '0.5', digest: 'sha256:package' }
  base.status = 'done'
  const complete = projectReleaseReport([base], options)
  assert.equal(complete.completeDeliveryReceipts, 1)
  assert.equal(complete.deliveryEvidence.historicalUnverified.length, 0)
  const nonGit = projectReleaseReport([task('local-result', 'done', { completionPolicy: 'non_git' }), task('old-result', 'done')], options)
  assert.equal(nonGit.deliveryEvidence.localCompleted.length, 1)
  assert.equal(nonGit.completeDeliveryReceipts, 0)
  assert.equal(nonGit.deliveryEvidence.historicalUnverified.length, 1, 'local completion stays distinct from unknown Git history')
})


test('done retained sources stay visible with reason, accountable owner and cleanup trigger', () => {
  const commit = 'a'.repeat(40)
  const cleanup = { state: 'retained', worktreePath: '/fixture/owned-source', sourceCommit: commit, sourceBranch: 'feat/source',
    approvedBy: 'lead', reason: 'Consumer still needs the source', ownerAgentId: 'source-owner', nextAction: 'Retire after consumer completion' }
  const retained = task('retained', 'done', {
    completionPolicy: 'git', evidence: { commit }, acceptedCandidate: { commit, qaResultId: 'qa-pass' },
    deliveryReceipt: { candidate: { commit, qaResultId: 'qa-pass' }, integration: { targetRef: 'main', targetCommit: commit, method: 'ancestor' },
      push: { state: 'verified', remote: 'origin', ref: 'main', oid: commit }, ci: { state: 'passed', commit, runRefs: ['fixture-ci'] }, cleanup }
  })
  const model = projectReleaseReport([retained], options)
  assert.equal(model.completeDeliveryReceipts, 1)
  assert.equal(model.deliveryEvidence.retainedSources[0].nextAction, cleanup.nextAction)
  const markup = renderToStaticMarkup(React.createElement(ReleaseReport, { model, state: 'ready', scopeLabel: 'Fixture',
    onRetry() {}, taskLink: id => ({ href: `#tasks/${id}`, onClick() {} }) }))
  for (const text of ['Retained task sources', cleanup.worktreePath, cleanup.reason, cleanup.ownerAgentId, cleanup.nextAction, 'remain present']) assert.ok(markup.includes(text), text)
  const missing = structuredClone(retained)
  delete (missing.metadata!.deliveryReceipt as { cleanup: Record<string, unknown> }).cleanup.nextAction
  const unverified = projectReleaseReport([missing], options)
  assert.equal(unverified.completeDeliveryReceipts, 0)
  assert.equal(unverified.deliveryEvidence.retainedSources.length, 1, 'malformed retention stays visible for follow-up')
})
