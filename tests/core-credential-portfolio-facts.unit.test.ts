import assert from 'node:assert/strict'
import test from 'node:test'
import { readCredentialPortfolioFacts, readCredentialPortfolioSummary, type CredentialPortfolioReader, type CredentialPortfolioRow } from '../src/core/credentials/portfolio-facts.js'

const scope = { listId: 'work::workspace-example', workspaceId: 'example', namespace: 'work' }
function source(rows: CredentialPortfolioRow[], declared = rows.length): CredentialPortfolioReader {
  return {
    async snapshot() { return { ...scope, snapshotId: 'fixed', taskCount: declared, roster: [] } },
    async page(_snapshot, offset, limit) { return { snapshotId: 'fixed', offset, rows: rows.slice(offset, offset + limit) } }
  }
}
function row(id: string): CredentialPortfolioRow {
  return { id, listId: scope.listId, title: id, status: 'ready', priority: 2, updatedAt: '2026-10-18T00:00:00Z', unsatisfiedDependencyCount: 0 }
}

test('projected portfolio includes the entire universe across more than 256 rows', async () => {
  const rows = Array.from({ length: 300 }, (_, i) => row(String(i)))
  const result = await readCredentialPortfolioSummary(source(rows), scope, { sampleLimit: 1 })
  assert.equal(result.totalTasks, 300)
  assert.equal(result.statusCounts.ready, 300)
})

test('projected portfolio refuses incomplete counts, changed snapshots and duplicate pages', async () => {
  await assert.rejects(readCredentialPortfolioFacts(source([row('a')], 2), scope), /incomplete_projection/)
  await assert.rejects(readCredentialPortfolioFacts(source([row('a')], 0), scope), /incomplete_projection/)
  await assert.rejects(readCredentialPortfolioFacts(source([row('a'), row('a')]), scope), /incomplete_projection/)
  const reader = source([row('a')])
  reader.page = async () => ({ snapshotId: 'changed', offset: 0, rows: [row('a')] })
  await assert.rejects(readCredentialPortfolioFacts(reader, scope), /incomplete_projection/)
})

test('projected portfolio keeps parent title, blocker and exact roster semantics', async () => {
  const parent = { ...row('parent'), metadata: {} }
  const child = { ...row('child'), metadata: { parentSummaryTaskId: 'parent', assignedAgentId: 'idle-agent' }, unsatisfiedDependencyCount: 1 }
  const reader = source([parent, child])
  reader.snapshot = async () => ({ ...scope, snapshotId: 'fixed', taskCount: 2, roster: [{ id: 'idle-agent', status: 'idle', isLive: true }] })
  const result = await readCredentialPortfolioFacts(reader, scope)
  assert.equal(result.tasks[0].summaryCandidate, true)
  assert.equal(result.tasks[1].item.summaryTitle, 'parent')
  assert.equal(result.tasks[1].blocked, true)
  assert.equal(result.tasks[1].staleAssigned, true)
})
