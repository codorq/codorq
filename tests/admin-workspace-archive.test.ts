import test from 'node:test'
import assert from 'node:assert/strict'
import {
  describeImpact,
  impactCounts,
  requestWorkspaceArchive,
  type ArchiveConfirmRequest,
  type ImpactSummary
} from '../web/src/admin/workspaceArchive.js'

const summary: ImpactSummary = { tasks: 12, findings: 3, qaResults: 4, agents: 2 }

function recorder() {
  const confirms: ArchiveConfirmRequest[] = []
  const archives: number[] = []
  return {
    confirms,
    archives,
    confirmWith: (answer: boolean) => async (request: ArchiveConfirmRequest) => {
      confirms.push(request)
      return answer
    },
    archive: async () => {
      archives.push(Date.now())
    }
  }
}

test('archiving is impossible before an explicit confirmation', async () => {
  const rec = recorder()
  const declined = await requestWorkspaceArchive({
    title: 'Legacy sandbox',
    impact: summary,
    loadImpact: async () => summary,
    confirm: rec.confirmWith(false),
    archive: rec.archive
  })
  assert.equal(declined.outcome, 'cancelled')
  assert.equal(rec.archives.length, 0, 'a declined confirmation must not reach the archive endpoint')
  assert.equal(rec.confirms.length, 1, 'the operator is asked exactly once')
})

test('a confirmed archive runs once and reports the outcome', async () => {
  const rec = recorder()
  const result = await requestWorkspaceArchive({
    title: 'Legacy sandbox',
    impact: summary,
    loadImpact: async () => summary,
    confirm: rec.confirmWith(true),
    archive: rec.archive
  })
  assert.equal(result.outcome, 'archived')
  assert.equal(rec.archives.length, 1)
})

test('the confirmation names the workspace, states the impact, and says the archive is restorable', async () => {
  const rec = recorder()
  await requestWorkspaceArchive({
    title: 'Legacy sandbox',
    impact: summary,
    loadImpact: async () => summary,
    confirm: rec.confirmWith(false),
    archive: rec.archive
  })
  const request = rec.confirms[0]
  assert.match(request.message, /Legacy sandbox/)
  assert.match(request.message, /12 tasks, 3 findings, 4 QA results, 2 agents/)
  assert.match(request.message, /can be restored/)
  assert.equal(request.danger, true)
  assert.equal(request.confirmLabel, 'Archive')
})

test('impact is loaded before the confirmation when it is not already on screen', async () => {
  const rec = recorder()
  let loads = 0
  await requestWorkspaceArchive({
    title: 'Legacy sandbox',
    loadImpact: async () => {
      loads += 1
      return summary
    },
    confirm: rec.confirmWith(false),
    archive: rec.archive
  })
  assert.equal(loads, 1)
  assert.match(rec.confirms[0].message, /12 tasks/)
})

test('an impact failure still produces a confirmation, and says the counts are missing', async () => {
  const rec = recorder()
  await requestWorkspaceArchive({
    title: 'Legacy sandbox',
    loadImpact: async () => {
      throw new Error('impact endpoint down')
    },
    confirm: rec.confirmWith(false),
    archive: rec.archive
  })
  assert.equal(rec.confirms.length, 1, 'a failed preflight must not swallow the confirmation')
  assert.match(rec.confirms[0].message, /could not be loaded/)
})

test('a second archive while one is in flight is refused, not queued', async () => {
  const rec = recorder()
  const result = await requestWorkspaceArchive({
    title: 'Legacy sandbox',
    impact: summary,
    loadImpact: async () => summary,
    confirm: rec.confirmWith(true),
    archive: rec.archive,
    pending: true
  })
  assert.equal(result.outcome, 'busy')
  assert.equal(rec.confirms.length, 0, 'a busy workspace does not re-prompt')
  assert.equal(rec.archives.length, 0)
})

test('a failing archive request is reported instead of being swallowed', async () => {
  const rec = recorder()
  const result = await requestWorkspaceArchive({
    title: 'Legacy sandbox',
    impact: summary,
    loadImpact: async () => summary,
    confirm: rec.confirmWith(true),
    archive: async () => {
      throw new Error('archive endpoint refused')
    }
  })
  assert.equal(result.outcome, 'failed')
  assert.equal(result.error, 'archive endpoint refused')
})

test('impact counts are labelled for display and for the confirmation text', () => {
  assert.deepEqual(impactCounts(summary).map((count) => count.label), ['tasks', 'findings', 'QA results', 'agents'])
  assert.equal(describeImpact(summary), '12 tasks, 3 findings, 4 QA results, 2 agents')
})
