import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  compactWorkspaceMyWorkForMcp,
  summarizeWorkspaceMyWorkForMcp,
  boundWorkspaceMyWorkFullForMcp,
  describeWorkspaceMyWorkReceipt,
  myWorkResponseChars,
  MY_WORK_CLIP_MARKER,
  MY_WORK_TITLE_CLIP,
  MY_WORK_COMPACT_RESPONSE_BUDGET,
  MY_WORK_COMPACT_RESPONSE_CEILING,
  MY_WORK_ROLE_QUEUE_CAP
} from '../src/mcp/payload-compaction.js'
import { RESPONSE_BUDGET } from '../src/mcp/response-budget.js'
import { deliverWithResponseMode } from '../src/mcp/tool-receipt.js'

function task(index: number, titleLength = 40): Record<string, unknown> {
  const title = `task ${index} `.padEnd(titleLength, 'x')
  return {
    id: `00000000-0000-0000-0000-${String(index).padStart(12, '0')}`,
    title,
    status: 'ready',
    priority: 1,
    displayRef: `Some Long Summary Title Repeated Per Row > ${title} (00000000-0000-0000-0000-${String(index).padStart(12, '0')})`,
    summaryTaskId: '11111111-1111-1111-1111-111111111111',
    summaryTitle: 'Some Long Summary Title Repeated Per Row'
  }
}

function finding(index: number): Record<string, unknown> {
  return {
    id: `f-${index}`,
    taskId: `t-${index}`,
    taskTitle: `task title ${index} `.padEnd(180, 'y'),
    severity: 'medium',
    category: 'design',
    status: 'open',
    title: `finding title ${index} `.padEnd(240, 'z'),
    detail: 'd'.repeat(4000),
    proposedFix: 'p'.repeat(2000),
    taskDisplayRef: `Summary > task title ${index} (t-${index})`
  }
}

function work(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ok: true,
    operatorLabel: 'cl-codorq-epsilon',
    displayName: 'cl-codorq-epsilon',
    assignedToMe: [],
    myInProgress: [],
    readyForMyRoles: {},
    openFindings: [],
    recentResults: [],
    channelAttention: [],
    openFindingsTotal: 0,
    recentResultsTotal: 0,
    channelAttentionTotal: 0,
    ...over
  }
}

test('a complete bounded event page survives every delivery mode with independent inbox position', () => {
  const cursor = Buffer.from(JSON.stringify({ v: 2, w: 'ws', l: 'lead', s: 100, m: { d: 7, f: '' } })).toString('base64url')
  const events = Array.from({ length: 100 }, (_, index) => ({
    sequence: index + 1, type: 'tasks.update', taskId: `task-${index}`,
    payload: { status: 'ready' }, createdAt: '2026-11-05T00:00:00.000Z'
  }))
  const source = work({ nextCursor: cursor, changesSinceLastCheck: events, moreChanges: true,
    inbox: { items: [{ id: 'db:7', topic: 'workspace/ws/lead', sender: 'human', message: 'instruction '.repeat(1000) }], pendingCount: 1 } })
  const compact = compactWorkspaceMyWorkForMcp(source) as any
  const full = boundWorkspaceMyWorkFullForMcp(source) as any
  assert.deepEqual(compact.changesSinceLastCheck.map((row: any) => row.sequence), events.map((row) => row.sequence))
  assert.equal(compact.changesSinceLastCheckTotal, undefined, 'no omitted event tail needs a total')
  assert.equal(full.changesSinceLastCheck.length, 100)
  assert.equal(compact.nextCursor, cursor)
  assert.equal(full.nextCursor, cursor)
  assert.equal(compact.moreChanges, true)
  assert.equal(compact.inbox.items[0].truncated, true)
  assert.equal(full.inbox.items[0].message, (source.inbox as any).items[0].message)
  const cacheDir = mkdtempSync(join(tmpdir(), 'complete-event-page-'))
  try {
    for (const shape of [compact, full]) for (const responseMode of ['inline', 'file-ref', 'receipt'] as const) {
      const delivered = deliverWithResponseMode({}, shape, {
        toolName: 'workspace_my_work', cacheDir, budget: 300, responseMode,
        describe: describeWorkspaceMyWorkReceipt
      })
      // Receipt mode falls back to the smaller file-ref; both cache the entire page.
      const page = delivered.kind === 'inline' ? delivered.data
        : delivered.kind === 'file-ref' ? JSON.parse(readFileSync(delivered.cachedPath, 'utf8')) : null
      assert.ok(page, 'an oversized page uses the existing lossless file-ref path')
      assert.equal(page.changesSinceLastCheck.length, 100)
      assert.equal(page.changesSinceLastCheck.at(-1).sequence, 100)
      assert.equal(page.nextCursor, cursor)
    }
  } finally { rmSync(cacheDir, { recursive: true, force: true }) }
})

test('workspace_my_work carries the compact naming reminder through compact, summary and full projections', () => {
  const reminder = 'Use the full agent displayName/callsign and task title in human-facing text; keep raw IDs in typed fields or secondary diagnostics.'
  const source = work({ operatorOutputReminder: reminder })
  const compact = compactWorkspaceMyWorkForMcp(source) as any
  assert.equal(compact.operatorOutputReminder, reminder)
  assert.equal((summarizeWorkspaceMyWorkForMcp(source) as any).operatorOutputReminder, reminder)
  assert.equal((boundWorkspaceMyWorkFullForMcp(source) as any).operatorOutputReminder, reminder)
})

test('compact my-work rows drop the redundant displayRef but keep id, title, status and priority', () => {
  const shaped = compactWorkspaceMyWorkForMcp(work({ assignedToMe: [task(1)] })) as any
  const row = shaped.assignedToMe[0]
  assert.equal(row.displayRef, undefined, 'displayRef repeats title and id and must not be in a compact row')
  assert.equal(row.id, '00000000-0000-0000-0000-000000000001')
  assert.equal(row.status, 'ready')
  assert.equal(row.priority, 1)
  assert.ok(typeof row.title === 'string' && row.title.length > 0, 'title stays: it is what the operator reads')
})

test('compact clips an over-long title and marks it so the reader knows to fetch task_get', () => {
  const shaped = compactWorkspaceMyWorkForMcp(work({ assignedToMe: [task(1, 400)] })) as any
  const title = shaped.assignedToMe[0].title as string
  assert.equal(title.length, MY_WORK_TITLE_CLIP + MY_WORK_CLIP_MARKER.length)
  assert.ok(title.endsWith(MY_WORK_CLIP_MARKER), 'a clipped title must carry the clip marker')
})

test('compact never caps the agent own assigned or in-progress work, only the role-pull lanes', () => {
  const assigned = Array.from({ length: 9 }, (_, index) => task(index + 1))
  const inProgress = Array.from({ length: 7 }, (_, index) => task(index + 20))
  const roleQueue = Array.from({ length: 9 }, (_, index) => task(index + 40))
  const shaped = compactWorkspaceMyWorkForMcp(work({
    assignedToMe: assigned,
    myInProgress: inProgress,
    readyForMyRoles: { dev: roleQueue }
  })) as any

  assert.equal(shaped.assignedToMe.length, 9, 'directly assigned work must never be hidden by the diet')
  assert.equal(shaped.myInProgress.length, 7, 'in-flight work must never be hidden by the diet')
  assert.ok(shaped.readyForMyRoles.dev.length <= MY_WORK_ROLE_QUEUE_CAP)
  assert.equal(shaped.readyForMyRolesCount, 9, 'the untruncated total must survive next to the capped lane')
})

test('compact keeps explicit zero counts so an empty queue cannot be confused with a missing field', () => {
  const shaped = compactWorkspaceMyWorkForMcp(work()) as any
  assert.equal(shaped.assignedToMeCount, 0)
  assert.equal(shaped.myInProgressCount, 0)
  assert.equal(shaped.readyForMyRolesCount, 0)
})

test('compact keeps totals beside every capped list', () => {
  const shaped = compactWorkspaceMyWorkForMcp(work({
    openFindings: Array.from({ length: 6 }, (_, index) => finding(index)),
    openFindingsTotal: 6,
    channelAttention: Array.from({ length: 10 }, (_, index) => ({
      type: 'message',
      topic: 'workspace/codorq-runtime/lead',
      sender: 'codex-codorq-runtime-212',
      message: 'm'.repeat(900),
      eventTaskId: `t-${index}`
    })),
    channelAttentionTotal: 10
  })) as any

  assert.ok(shaped.openFindings.length < 6)
  assert.equal(shaped.openFindingsTotal, 6)
  assert.ok(shaped.channelAttention.length < 10)
  assert.equal(shaped.channelAttentionTotal, 10)
  for (const row of shaped.channelAttention) {
    assert.ok((row.message as string).length < 900, 'channel prose is clipped in compact')
  }
})

function heavyBoard(titleLength: number, laneRows: number, channelChars: number): Record<string, unknown> {
  const lane = (offset: number) => Array.from({ length: laneRows }, (_, index) => task(offset + index, titleLength))
  return work({
    assignedToMe: [task(1, titleLength)],
    myInProgress: [task(2, titleLength)],
    readyForMyRoles: { dev: lane(100), reviewer: lane(200), qa: lane(300) },
    openFindings: Array.from({ length: 6 }, (_, index) => finding(index)),
    openFindingsTotal: 6,
    channelAttention: Array.from({ length: 10 }, () => ({
      type: 'message',
      topic: 'workspace/codorq-runtime/agent/claude-codorq-runtime-556',
      sender: 'codex-codorq-runtime-212',
      message: 'm'.repeat(channelChars)
    })),
    channelAttentionTotal: 10
  })
}

// What the acceptance criterion actually constrains is the response the agent reads, so measure
// that: the handler wraps the payload in the inline delivery envelope and pretty-prints it. The
// shaper now measures the same thing, so this recomputes it independently of the implementation
// rather than importing the helper, and asserts the 5,000-character ceiling.
const MY_WORK_RESPONSE_CEILING = MY_WORK_COMPACT_RESPONSE_CEILING

function responseTextChars(payload: unknown): number {
  return JSON.stringify({ kind: 'inline', data: payload }, null, 2).length
}

test('the shaper measures the same response envelope the handler emits', () => {
  const shaped = compactWorkspaceMyWorkForMcp(work({ assignedToMe: [task(1)] }))
  assert.equal(
    myWorkResponseChars(shaped),
    responseTextChars(shaped),
    'the budget must be measured against the real inline envelope, not the bare payload'
  )
})

// The regression that motivated the budget-aware shaper: a three-role agent carries three role
// lanes and blew the ceiling on the live board (9,857 response characters) while a single-role
// lead fitted, so one fixed set of caps could not hold the budget. This fixture is deliberately
// heavier than the live board it came from - longer titles, more findings, more channel rows.
test('compact holds the response ceiling for a board heavier than the live one', () => {
  const size = responseTextChars(compactWorkspaceMyWorkForMcp(heavyBoard(120, 5, 240)))
  assert.ok(
    size < MY_WORK_RESPONSE_CEILING,
    `compact response must stay under the check-in ceiling, got ${size} >= ${MY_WORK_RESPONSE_CEILING}`
  )
})

test('compact holds the response budget for a live-shaped board', () => {
  const size = myWorkResponseChars(compactWorkspaceMyWorkForMcp(heavyBoard(90, 4, 160)))
  assert.ok(
    size <= MY_WORK_COMPACT_RESPONSE_BUDGET,
    `live-shaped compact response must stay within the budget, got ${size} > ${MY_WORK_COMPACT_RESPONSE_BUDGET}`
  )
})

// The live post-restart regression this task exists to fix: compact measured 5,092 and 5,185
// response characters against a 4,750 PAYLOAD target that the shaper was checking instead of the
// response. The envelope costs 2 characters per payload line plus ~35, so a board carrying many
// short rows pays far more for it than a board of the same byte size made of longer lines - and
// assignedToMe / myInProgress are never capped, so an agent whose own queue is busy runs out of
// rungs while still over the ceiling. This fixture is that shape: several own rows carrying
// execution blocks, three role lanes, findings and channel rows. It measured 5,141 response
// characters before the fix.
function ownWorkHeavyBoard(ownRows: number): Record<string, unknown> {
  const execution = {
    inProgressSince: '2026-08-12T14:00:21.923Z',
    needsFirstEvidence: true,
    staleInProgress: true,
    classification: 'stalled',
    recommendedAction: 'Inspect the assigned terminal session and request a fresh task_activity_ping. Automatic recovery is disabled.'
  }
  const ownTask = (index: number, withExecution: boolean) => ({
    ...task(index, 84),
    status: 'in_progress',
    priority: 0,
    ...(withExecution ? { execution } : {})
  })
  const lane = (offset: number) => Array.from({ length: 4 }, (_, index) => task(offset + index, 60))
  return work({
    assignedToMe: Array.from({ length: ownRows }, (_, index) => ownTask(index, index < 2)),
    myInProgress: [ownTask(90, true)],
    readyForMyRoles: { dev: lane(100), reviewer: lane(200), qa: lane(300) },
    openFindings: Array.from({ length: 3 }, (_, index) => finding(index)),
    openFindingsTotal: 3,
    channelAttention: Array.from({ length: 5 }, () => ({
      type: 'message',
      topic: 'workspace/codorq-runtime/lead',
      sender: 'codex-codorq-runtime-212',
      message: 'm'.repeat(200)
    })),
    channelAttentionTotal: 5,
    recentResultsTotal: 100
  })
}

test('compact holds the ceiling on the own-work-heavy board that produced the live 5,092-5,185 regression', () => {
  const size = responseTextChars(compactWorkspaceMyWorkForMcp(ownWorkHeavyBoard(5)))
  assert.ok(
    size < MY_WORK_RESPONSE_CEILING,
    `an own-work-heavy check-in must stay under the ceiling, got ${size} >= ${MY_WORK_RESPONSE_CEILING}`
  )
})

// The ceiling must hold as the queue grows, not just at one fixture size - AC2 asks for
// deterministic bounding as the lists grow, and this is the direction that previously ran out of
// rungs rather than tightening. Eight own rows is well past the live board (2-3) that produced the
// regression; see the test below for why this stops at eight rather than at an arbitrary larger N.
test('compact holds the ceiling as own work grows, and still shows every own row', () => {
  for (const ownRows of [1, 3, 5, 8]) {
    const shaped = compactWorkspaceMyWorkForMcp(ownWorkHeavyBoard(ownRows)) as any
    const size = responseTextChars(shaped)
    assert.ok(
      size < MY_WORK_RESPONSE_CEILING,
      `own-work-heavy board with ${ownRows} assigned rows must stay under the ceiling, got ${size}`
    )
    assert.equal(shaped.assignedToMe.length, ownRows, 'no own row may be dropped to make the budget')
    assert.equal(shaped.myInProgress.length, 1, 'in-flight work must survive every rung')
  }
})

// The honest boundary, pinned so nobody later mistakes it for a bug or "fixes" it by capping own
// work. assignedToMe and myInProgress are deliberately unbounded - an agent must always see all of
// its own work - so for ANY fixed rung ladder there is a queue size whose own rows alone exceed a
// fixed character ceiling. No amount of extra rungs removes that; only capping own work would, and
// that is the one thing the diet may never do. What must hold past the boundary is that the
// degradation stays graceful: every row still present, still inline rather than spilled to a
// file-ref, and growing linearly with the queue instead of exploding.
test('past the own-work boundary the payload still keeps every row, stays inline and grows linearly', () => {
  const sizes = [10, 12, 16].map((ownRows) => {
    const shaped = compactWorkspaceMyWorkForMcp(ownWorkHeavyBoard(ownRows)) as any
    assert.equal(shaped.assignedToMe.length, ownRows, 'own rows are never dropped, even past the ceiling')
    assert.equal(shaped.myInProgress.length, 1, 'in-flight work is never dropped, even past the ceiling')
    const size = responseTextChars(shaped)
    assert.ok(
      size <= RESPONSE_BUDGET,
      `past the ceiling the check-in must still be delivered inline, got ${size} > ${RESPONSE_BUDGET}`
    )
    return size
  })
  const [tenRows, twelveRows, sixteenRows] = sizes
  const perRow = (twelveRows - tenRows) / 2
  assert.ok(perRow > 0, 'growth must be monotonic in the size of the queue')
  assert.ok(
    Math.abs((sixteenRows - twelveRows) / 4 - perRow) < perRow * 0.25,
    `growth must stay linear in queue size, got ${JSON.stringify(sizes)}`
  )
})

// Shedding the execution block is how an own-work-heavy board makes budget without dropping a row,
// so what it sheds must be the repeated advisory prose and never the signal that a row is stalled.
test('a tightened row keeps its stall signal and drops only the repeated advisory prose', () => {
  const shaped = compactWorkspaceMyWorkForMcp(ownWorkHeavyBoard(12)) as any
  const stalled = shaped.assignedToMe.find((row: any) => row.execution)
  assert.ok(stalled, 'the stalled row must still carry an execution block at the tightest rung')
  assert.equal(stalled.execution.staleInProgress, true, 'the stall signal must survive')
  assert.equal(stalled.execution.classification, 'stalled', 'the classification an agent routes by must survive')
  assert.equal(
    stalled.execution.recommendedAction,
    undefined,
    'the long constant advisory sentence repeated on every stalled row is what gets shed'
  )
})

// The ladder is best-effort toward the check-in target, not an absolute guarantee: a pathological
// board (every title 220 chars, every channel row 600) lands above the target even on the tightest
// rung. What must always hold is the harder ceiling - it stays inline instead of spilling to a
// file-ref - and that shaping a heavier board never produces a bigger payload.
test('compact degrades monotonically and stays inline even for a pathological board', () => {
  const realistic = JSON.stringify(compactWorkspaceMyWorkForMcp(heavyBoard(120, 5, 240)), null, 2).length
  const pathological = JSON.stringify(compactWorkspaceMyWorkForMcp(heavyBoard(220, 12, 600)), null, 2).length

  assert.ok(
    pathological <= RESPONSE_BUDGET,
    `even a pathological board must stay inline, got ${pathological} > ${RESPONSE_BUDGET}`
  )
  assert.ok(
    pathological < realistic * 2,
    `a 2x-heavier board must not produce a proportionally bigger payload, got ${pathological} vs ${realistic}`
  )
})

test('bounded full keeps every row and id, drops the duplicated taskDisplayRef and clips unbounded prose', () => {
  const findings = Array.from({ length: 6 }, (_, index) => finding(index))
  const bounded = boundWorkspaceMyWorkFullForMcp(work({
    openFindings: findings,
    openFindingsTotal: 6,
    recentResults: [{ id: 'q-1', taskId: 't-1', taskDisplayRef: 'Summary > t (t-1)', outcome: 'pass', notes: 'n'.repeat(5000) }]
  })) as any

  assert.equal(bounded.openFindings.length, 6, 'full must not drop rows: a lead routes from this list')
  assert.deepEqual(
    bounded.openFindings.map((row: any) => row.id),
    findings.map((row) => row.id),
    'every finding id survives bounding'
  )
  for (const row of bounded.openFindings) {
    assert.equal(row.taskDisplayRef, undefined, 'taskDisplayRef repeats taskTitle + taskId')
    assert.ok((row.detail as string).endsWith(MY_WORK_CLIP_MARKER), 'unbounded finding prose is clipped')
    assert.ok((row.proposedFix as string).endsWith(MY_WORK_CLIP_MARKER))
  }
  assert.equal(bounded.recentResults[0].taskDisplayRef, undefined)
  assert.ok((bounded.recentResults[0].notes as string).endsWith(MY_WORK_CLIP_MARKER))
})

test('bounded full passes a failed payload through untouched', () => {
  const failed = { ok: false, errorCode: 'workspace_not_found' }
  assert.deepEqual(boundWorkspaceMyWorkFullForMcp(failed), failed)
})
