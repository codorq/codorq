/**
 * Isolated, seeded runtime for the theme evidence matrix (task a0744280).
 *
 * QA failed the first candidate because the state vocabulary was argued from token math and two
 * resting Cockpit screenshots. Checking it properly needs the real operator surfaces populated
 * densely enough to show hierarchy, in states that are otherwise reached only by waiting for the
 * live system to happen to be in them.
 *
 * This boots the branch's own web server against a throwaway sqlite database on its own port and
 * CODORQ_DIR, so nothing here touches the operator's runtime. It supersedes the proxy mode in
 * theme-preview-server.mjs for the populated case: that one forwarded read-only GETs to the live
 * runtime because hand-written fixtures did not match the response contracts, which made the
 * evidence depend on whatever the fleet was doing at the time.
 *
 * Usage: npx tsx scripts/theme-evidence-preview.ts [--port 4195] [--state populated|empty]
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryService } from '../src/core/service.js'
import { startWebServer } from '../src/web/server.js'
import { createTestMemoryDb } from '../tests/support/memory-db.js'
import { partialServiceOptions } from '../tests/support/service-options.js'

const port = Number(process.argv[process.argv.indexOf('--port') + 1]) || 4195
const stateIndex = process.argv.indexOf('--state')
const state = stateIndex === -1 ? 'populated' : process.argv[stateIndex + 1]
const WS = 'theme-ws'
const LIST = `work::workspace-${WS}`

const dataDir = mkdtempSync(join(tmpdir(), 'codorq-theme-preview-'))
process.env.CODORQ_DIR = dataDir
process.env.CODORQ_LOGGING_DIR = join(dataDir, 'runtime-logs')
process.env.CODORQ_LOGGING_CONSOLE = 'false'
process.env.CODORQ_EVENTS_DIR = join(dataDir, 'events')
process.env.CODORQ_CHANNEL_SOCKET = join(dataDir, 'channel.sock')

const db = await createTestMemoryDb()
const service = new MemoryService(db, partialServiceOptions({ namespace: 'work', schedulerDisabled: true }))
await service.upsertWorkspaceAsync({ id: WS, title: 'Theme evidence workspace', paths: [dataDir] })

if (state === 'populated') {
  const operator = await service.registerAgentInstance({
    workspaceId: WS, family: 'human', roles: ['lead', 'dev'], sessionId: 'theme-preview-operator'
  })
  // Separation of duties is enforced on the real transitions, so the fixture needs three distinct
  // actors rather than one omnipotent one.
  const reviewer = await service.registerAgentInstance({
    workspaceId: WS, family: 'human', roles: ['reviewer', 'dev'], sessionId: 'theme-preview-reviewer'
  })
  const qa = await service.registerAgentInstance({
    workspaceId: WS, family: 'human', roles: ['qa'], sessionId: 'theme-preview-qa'
  })
  const actorFor = (status: string) =>
    ['review_in_progress', 'changes_required', 'ready_for_qa'].includes(status) ? reviewer.id
      : ['qa_in_progress', 'done', 'qa_failed'].includes(status) ? qa.id
        : operator.id

  const seed = (title: string, metadata: Record<string, unknown> = {}, status = 'ready') =>
    service.createTaskAsync({
      listId: LIST, title, status: status as any,
      metadata: { workspaceId: WS, acceptanceCriteria: ['ok'], testPlan: ['ok'], requiredRoles: ['dev'], ...metadata }
    })

  const summary = await seed('Ship Codorq 0.5.0: operator cockpit, quiet runtime, fleet recovery', {
    isSummaryTask: true, delivery: { releaseVersion: '0.5.0' }
  }, 'draft')

  // One task per status the board renders, so status chips, the blocked treatment and the
  // review/QA lanes are all on screen at once rather than one at a time.
  // Each status is walked through the real lifecycle rather than assigned directly: the status
  // machine refuses shortcuts, and a fixture that bypassed it would not be the states the operator
  // actually sees.
  const rows: Array<[string, string[]]> = [
    ['Recalibrate Dark Teal and Dark Blue for clear cockpit hierarchy', ['in_progress']],
    ['Run planned-restart recovery from the real boot sequence', ['in_progress', 'ready_for_review']],
    ['Ingest token and compute usage with confidence', ['in_progress', 'ready_for_review', 'review_in_progress', 'changes_required']],
    ['Make channel delivery fail closed for invalid addressing', ['blocked']],
    ['Extend quiet MCP receipts across task and channel', ['in_progress', 'ready_for_review', 'review_in_progress', 'ready_for_qa']],
    ['Write and validate the 0.5 first-run Quick Start', ['in_progress', 'ready_for_review', 'review_in_progress', 'ready_for_qa', 'qa_in_progress', 'done']],
    ['Retire the legacy pane resolver', ['cancelled']],
    ['Give the release rail an accessible status region', []]
  ]
  const created: Record<string, string> = {}
  for (const [title, path] of rows) {
    const task = await seed(title, { summaryTaskId: summary.id, handoff: 'Seeded for theme evidence capture.' })
    for (const status of path) {
      await service.updateTaskAsync({ id: task.id, status: status as any, actorAgentId: actorFor(status) })
    }
    created[path.length > 0 ? path[path.length - 1] : 'ready'] = task.id
  }

  // Findings drive the warning and error vocabulary on Review/QA and the Cockpit attention lane.
  for (const [severity, title] of [
    ['critical', 'Retention is an unused helper rather than an enforced boundary'],
    ['high', 'Required browser-state validation is absent'],
    ['medium', 'Derived totals double-count cached token subsets'],
    ['low', 'Reorder controls have no visible focus ring at 125%']
  ] as const) {
    await service.createReviewFindingAsync({
      workspaceId: WS, taskId: created.ready_for_review, authorAgentId: reviewer.id,
      severity, category: 'bug', title, detail: 'Seeded for theme evidence capture.'
    })
  }

  await service.addQaResultAsync({
    workspaceId: WS, taskId: created.ready_for_qa, agentId: qa.id, outcome: 'fail',
    executedChecks: ['Ran the contrast matrix', 'Inspected both dark themes'],
    failingChecks: ['State evidence incomplete'], notes: 'Seeded for theme evidence capture.'
  })
}

const runtime = await startWebServer({ host: '127.0.0.1', port, db, startIdleWakeTimer: false })
console.log(`theme evidence preview (${state}) on http://${runtime.host}:${runtime.port}/app`)
console.log(`workspace ${WS}`)
