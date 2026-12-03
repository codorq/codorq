import test from 'node:test'
import assert from 'node:assert/strict'
import { taskIntegrationPlan } from '../src/core/integration-plan.js'
import { deliveryPolicyProblems } from '../src/core/delivery-receipt.js'

const candidate = 'a'.repeat(40)
const target = 'b'.repeat(40)
const qaResultId = 'qa-pass'
const base = {
  status: 'tested',
  dependsOn: ['first', 'second'],
  metadata: {
    workspaceId: 'delivery-workspace',
    completionPolicy: 'git',
    lastImplementerAgentId: 'author',
    deliveryPolicy: { repository: 'workspace', targetRef: 'main', requires: ['ci', 'push'] },
    evidence: { commit: candidate },
    acceptedCandidate: { commit: candidate, qaResultId }
  }
}

test('the lead policy and accepted candidate yield an actionable ordered plan', () => {
  const plan = taskIntegrationPlan(base)
  assert.equal(plan?.repository, 'workspace:delivery-workspace')
  assert.equal(plan?.targetRef, 'refs/heads/main')
  assert.equal(plan?.ownerAgentId, 'author')
  assert.deepEqual(plan?.prerequisiteTaskIds, ['first', 'second'])
  assert.deepEqual(taskIntegrationPlan({ ...base, blockedBy: ['first'] })?.blockingTaskIds, ['first'])
  assert.match(taskIntegrationPlan({ ...base, laneHeldByTaskId: 'other-integration' })?.blocker || '', /held by task other-integration/)
  assert.deepEqual(plan?.steps.map(step => step.id), ['integrate', 'ci', 'push', 'cleanup'])
  assert.equal(plan?.nextStep, 'integrate')
  assert.equal(plan?.qaResultId, qaResultId)
  assert.equal(taskIntegrationPlan({ ...base, assignedAgentId: 'current-owner', workspaceId: 'actual-workspace' })?.ownerAgentId, 'current-owner')
  assert.equal(taskIntegrationPlan({ ...base, assignedAgentId: 'current-owner', workspaceId: 'actual-workspace' })?.repository, 'workspace:actual-workspace')
})

test('recorded integration advances only with candidate-bound receipts; delivery gates remain separate', () => {
  const task = structuredClone(base)
  const metadata = task.metadata as Record<string, unknown>
  metadata.integrationOwnerAgentId = 'replacement'
  metadata.deliveryReceipt = {
    candidate: { commit: candidate, qaResultId },
    integration: { targetRef: 'main', targetCommit: target, method: 'ancestor' },
    ci: { state: 'passed', commit: target, runRefs: ['build/123'] },
    push: { state: 'verified', remote: 'origin', ref: 'main', oid: target },
    cleanup: { state: 'retired', worktreePath: '/owned/tree' }
  }
  const complete = taskIntegrationPlan(task)
  assert.equal(complete?.ownerAgentId, 'replacement')
  assert.equal(complete?.recordedTargetCommit, target)
  assert.equal(complete?.nextStep, undefined)
  assert.ok(complete?.steps.every(step => step.state === 'recorded'))
  assert.equal(complete?.verifiedTargetCommit, undefined, 'a delivery receipt alone does not verify main inclusion')
  metadata.sourceIntegration = { candidateCommit: candidate, qaResultId, targetRef: 'main', targetCommit: target, verifiedAt: '2026-10-12T00:00:00Z' }
  assert.equal(taskIntegrationPlan(task)?.verifiedTargetCommit, target)
  ;(metadata.deliveryReceipt as { push: { oid: string } }).push.oid = candidate
  assert.equal(taskIntegrationPlan(task)?.nextStep, 'push')
  assert.equal(taskIntegrationPlan(task)?.blocker, undefined, 'push authorization comes from workspace policy, not a global joint-review rule')
  ;(metadata.deliveryReceipt as { candidate: { qaResultId: string } }).candidate.qaResultId = 'other-qa'
  assert.equal(taskIntegrationPlan(task)?.nextStep, 'integrate')
  ;(metadata.deliveryReceipt as { candidate: { qaResultId: string } }).candidate.qaResultId = qaResultId
  ;(metadata.deliveryReceipt as { integration: { method: string } }).integration.method = 'mapped_cherry_pick'
  assert.equal(taskIntegrationPlan(task)?.nextStep, 'integrate', 'an unmapped cherry-pick is not an integration receipt')
})

test('abbreviated receipt commits follow the same prefix rule as the runtime close gate', () => {
  const task = structuredClone(base)
  const metadata = task.metadata as Record<string, unknown>
  metadata.deliveryReceipt = {
    candidate: { commit: candidate.slice(0, 12), qaResultId },
    integration: { targetRef: 'main', targetCommit: target.slice(0, 12), method: 'ancestor' },
    ci: { state: 'passed', commit: target, runRefs: ['build/123'] },
    push: { state: 'verified', remote: 'origin', ref: 'main', oid: target },
    cleanup: { state: 'retired', worktreePath: '/owned/tree' }
  }
  const plan = taskIntegrationPlan(task)
  assert.equal(plan?.recordedTargetCommit, target.slice(0, 12))
  assert.deepEqual(plan?.steps.map(step => step.state), ['recorded', 'recorded', 'recorded', 'recorded'])
  assert.equal(plan?.nextStep, undefined)
  ;(metadata.deliveryReceipt as { ci: { commit: string } }).ci.commit = candidate
  assert.equal(taskIntegrationPlan(task)?.nextStep, 'ci')
  ;(metadata.deliveryReceipt as { integration: { targetCommit: string } }).integration.targetCommit = ` ${target.slice(0, 12)} `
  assert.equal(taskIntegrationPlan(task)?.nextStep, 'integrate', 'a padded revision is not a recorded commit reference')
})

test('non-Git results have no integration plan; unaccepted Git work cannot appear integrated', () => {
  assert.equal(taskIntegrationPlan({ ...base, metadata: { ...base.metadata, completionPolicy: 'non_git' } }), undefined)
  assert.equal(taskIntegrationPlan({ ...base, status: 'ready_for_qa' })?.nextStep, undefined)
  assert.equal(taskIntegrationPlan({ ...base, status: 'ready_for_qa' })?.blocker, 'Awaiting QA acceptance.')
  assert.equal(taskIntegrationPlan({ ...base, metadata: { ...base.metadata, acceptedCandidate: { commit: target, qaResultId } } })?.acceptedCommit, undefined)
})

test('the delivery policy accepts one ordered gate sequence in the workspace repository', () => {
  assert.deepEqual(deliveryPolicyProblems({ repository: 'workspace', targetRef: 'main', requires: ['ci', 'push'] }), [])
  assert.match(deliveryPolicyProblems({ repository: '/foreign/repo', requires: ['push', 'push'] }).join(' '), /repository.*workspace/)
  assert.match(deliveryPolicyProblems({ requires: ['push', 'push'] }).join(' '), /must not repeat/)
})
