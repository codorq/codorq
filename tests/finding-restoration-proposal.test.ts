import test from 'node:test'
import assert from 'node:assert/strict'
import { findingRestorationFingerprint, proposeFindingRestoration } from '../src/core/finding-routing.js'

const task = () => {
  const value = {
  id: 't', status: 'changes_required', metadata: {
    assignedAgentId: 'dev',
    routing: { assignedAgentId: 'dev', claimMode: 'open_finding_route' },
    openFindingRouting: { nextStatus: 'changes_required', previousStatus: 'review_in_progress', selectedAgentId: 'dev' }
  }
  } as any
  value.metadata.openFindingRouting.restorationMetadataSha256 = findingRestorationFingerprint(value.metadata)
  return value
}

test('restoration proposal retains a newer owner and does not revive a review claim', () => {
  const changed = task()
  changed.metadata.assignedAgentId = 'reviewer'
  assert.equal(proposeFindingRestoration(changed, [])?.pending, true)
  const sameOwnerNewClaim = task()
  sameOwnerNewClaim.metadata.assignedClaim = { claimedAt: 'later' }
  const pending = proposeFindingRestoration(sameOwnerNewClaim, [])
  assert.equal(pending?.pending, true)
  assert.equal(pending?.status, 'changes_required')
  assert.equal(pending?.metadata.assignedAgentId, 'dev')
  const result = proposeFindingRestoration(task(), [])
  assert.equal(result?.status, 'ready_for_review')
  assert.equal(result?.metadata.assignedAgentId, undefined)
})

test('restoration proposal does not ignore an open blocker', () => {
  const blocker = { id: 'f', status: 'open', severity: 'high', category: 'bug', blocking: true } as any
  assert.equal(proposeFindingRestoration(task(), [blocker]), null)
})

test('wake bookkeeping does not block restoration but an unrelated metadata edit does', () => {
  const current = task()
  current.metadata.wakeSubmission = { state: 'inserted', agentId: 'dev' }
  current.metadata.wakeBackoff = { retry: 1 }
  assert.equal(proposeFindingRestoration(current, [])?.status, 'ready_for_review')
  current.metadata.reviewInstructions = 'new owner decision'
  assert.equal(proposeFindingRestoration(current, [])?.pending, true)
})
