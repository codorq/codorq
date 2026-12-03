import test from 'node:test'
import assert from 'node:assert/strict'
import { planOpenFindingRoute, pruneFindingCorrectionGeneration, withFindingVerificationHandoff } from '../src/core/finding-routing.js'

const sha = 'a'.repeat(64)
const finding = { id: 'f1', updatedAt: '2026-10-30T10:00:00.000Z', authorAgentId: 'reviewer', status: 'open' }

function submitted(manifestSha256: string) {
  const current = {
    id: 't1', status: 'in_progress', metadata: {
      assignedAgentId: 'dev', completionPolicy: 'non_git', openFindingRouting: { findingVersions: { f1: finding.updatedAt }, findingGeneration: '7' }
    }
  } as any
  const metadata = withFindingVerificationHandoff(current, {
    ...current.metadata, evidence: { manifestSha256 }, lastImplementerAgentId: 'dev'
  }, 'ready_for_review', 'dev', '2026-10-30T10:01:00.000Z', '7')
  return { ...current, status: 'review_in_progress', metadata }
}

test('a stale or missing semantic generation cannot create a handoff', () => {
  const current = { id: 't', status: 'in_progress', metadata: {
    assignedAgentId: 'dev', completionPolicy: 'non_git',
    openFindingRouting: { findingVersions: { f1: finding.updatedAt }, findingGeneration: '7' }
  } } as any
  const metadata = { ...current.metadata, evidence: { manifestSha256: sha } }
  assert.equal(withFindingVerificationHandoff(current, metadata, 'ready_for_review', 'dev', 'now', '8')?.openFindingVerification, undefined)
  assert.equal(withFindingVerificationHandoff(current, metadata, 'ready_for_review', 'dev', 'now')?.openFindingVerification, undefined)
})

test('sealed non-Git rework permits independent verification of the same finding generation', () => {
  const task = submitted(sha)
  assert.equal(task.metadata.openFindingVerification.manifestSha256, sha)
  const plan = planOpenFindingRoute({
    workspaceId: 'w', task, finding: finding as any, blockingFindings: [finding as any], dispatchableAgents: [], findingGeneration: '7'
  }, [], 'work', 'now')
  assert.equal(plan, null)
})

test('unsealed or changed non-Git evidence does not authorize verification exemption', () => {
  assert.equal(submitted('abc').metadata.openFindingVerification, undefined)
  const task = submitted(sha)
  task.metadata.evidence.manifestSha256 = 'b'.repeat(64)
  const plan = planOpenFindingRoute({
    workspaceId: 'w', task, finding: finding as any, blockingFindings: [finding as any], dispatchableAgents: [], findingGeneration: '7'
  }, [], 'work', 'now')
  assert.notEqual(plan, null)
})

test('a newly opened blocker does not inherit the prior verification generation', () => {
  const task = submitted(sha)
  const newFinding = { ...finding, id: 'f2', updatedAt: '2026-10-30T10:02:00.000Z' }
  const plan = planOpenFindingRoute({
    workspaceId: 'w', task, finding: newFinding as any,
    blockingFindings: [finding as any, newFinding as any], dispatchableAgents: [], findingGeneration: '8'
  }, [], 'work', 'now')
  assert.notEqual(plan, null)
})

test('a same-millisecond edit invalidates verification despite unchanged timestamps', () => {
  const task = submitted(sha)
  const revised = { ...finding, detail: 'Revised within the same clock tick' }
  const plan = planOpenFindingRoute({
    workspaceId: 'w', task, finding: revised as any, blockingFindings: [revised as any], dispatchableAgents: [], findingGeneration: '8'
  }, [], 'work', 'now')
  assert.notEqual(plan, null)
})

test('a manifest handoff is only created by the assigned implementer', () => {
  const current = {
    id: 't1', status: 'in_progress', metadata: {
      assignedAgentId: 'dev', completionPolicy: 'non_git', openFindingRouting: { findingVersions: { f1: finding.updatedAt }, findingGeneration: '7' }
    }
  } as any
  const result = withFindingVerificationHandoff(current, {
    ...current.metadata, evidence: { manifestSha256: sha }, lastImplementerAgentId: 'dev'
  }, 'ready_for_review', 'other', '2026-10-30T10:01:00.000Z', '7')
  assert.equal(result?.openFindingVerification, undefined)
})

test('a manifest alone cannot substitute for a Git candidate', () => {
  const current = {
    id: 't1', status: 'in_progress', metadata: {
      assignedAgentId: 'dev', completionPolicy: 'git', openFindingRouting: { findingVersions: { f1: finding.updatedAt }, findingGeneration: '7' }
    }
  } as any
  const result = withFindingVerificationHandoff(current, {
    ...current.metadata, evidence: { manifestSha256: sha }, lastImplementerAgentId: 'dev'
  }, 'ready_for_review', 'dev', '2026-10-30T10:01:00.000Z', '7')
  assert.equal(result?.openFindingVerification, undefined)
})

test('resolving one of multiple findings revokes the prior semantic generation', () => {
  const other = { ...finding, id: 'f2', updatedAt: '2026-10-30T10:00:01.000Z' }
  const task = submitted(sha)
  task.metadata.openFindingVerification.findingVersions.f2 = other.updatedAt
  task.metadata = pruneFindingCorrectionGeneration(task.metadata, 'f1')!
  assert.deepEqual(task.metadata.openFindingVerification.findingVersions, { f2: other.updatedAt })
  const plan = planOpenFindingRoute({
    workspaceId: 'w', task, finding: other as any, blockingFindings: [other as any], dispatchableAgents: [], findingGeneration: '8'
  }, [], 'work', 'now')
  assert.notEqual(plan, null)
})
