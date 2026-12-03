import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deliverWithResponseMode, type ResponseMode } from '../src/mcp/tool-receipt.js'
import {
  compactWorkspaceMyWorkForMcp,
  describeWorkspaceMyWorkReceipt,
  stripEmptyMcpFields,
  summarizeWorkspaceMyWorkForMcp
} from '../src/mcp/payload-compaction.js'

/**
 * The workspace_my_work receipt path as the handler actually runs it (findings 668e5fe5, 242b2c87).
 *
 * Both remaining foundation defects were invisible to the existing tests for the same reason: those
 * tests call describeWorkspaceMyWorkReceipt on a raw service response, while the handler describes
 * the COMPACTED projection. Anything the projection drops is therefore already gone by the time the
 * receipt is derived. So this file rebuilds the handler's exact sequence -- compact, summarize,
 * deliver, describe from the compacted payload -- and asserts on the envelope that would reach the
 * caller, not on the helper's return value.
 */

function withCacheDir<T>(fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'codorq-receipt-pipeline-'))
  try {
    return fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** Mirrors the workspace_my_work handler in src/mcp/server.ts for detail !== 'full'. */
function deliverLikeHandler(work: any, cacheDir: string, responseMode?: ResponseMode) {
  const full = compactWorkspaceMyWorkForMcp(work)
  const summary = stripEmptyMcpFields(summarizeWorkspaceMyWorkForMcp(work))
  return deliverWithResponseMode(summary, full, {
    toolName: 'workspace_my_work',
    cacheDir,
    responseMode,
    describe: (f: any) => describeWorkspaceMyWorkReceipt(f)
  })
}

function board(overrides: Record<string, unknown> = {}) {
  return {
    ok: true,
    operatorLabel: 'cl-codorq-eta',
    displayName: 'cl-codorq-eta',
    operatorOutputReminder: 'Use the full agent displayName/callsign and task title in human-facing text; keep raw IDs in typed fields or secondary diagnostics.',
    assignedToMe: Array.from({ length: 10 }, (_, i) => ({
      id: `1a2b3c4d-0000-4000-8000-${String(i).padStart(12, '0')}`,
      title: `A representative task title of ordinary length number ${i}`,
      status: 'ready',
      priority: 1
    })),
    myInProgress: [],
    myBlocked: [],
    readyForMyRoles: {},
    channelAttentionTotal: 3,
    openFindingsTotal: 2,
    nextCursor: 'opaque-cursor',
    changesSinceLastCheck: Array.from({ length: 40 }, (_, i) => ({
      sequence: 446020 + i,
      type: 'tasks.update',
      taskId: `1a2b3c4d-0000-4000-8000-${String(i).padStart(12, '0')}`,
      createdAt: '2026-09-12T10:42:02.005Z'
    })),
    ...overrides
  }
}

test('a same-count material change still reports noChange:false and changed:true through the handler path', () => {
  withCacheDir((dir) => {
    const envelope = deliverLikeHandler(board({ noChange: false, moreChanges: true }), dir, 'receipt')
    assert.equal(envelope.kind, 'receipt', 'this board is large enough that the receipt must win')
    const receipt = (envelope as any).receipt
    // The defect: the compact projection kept only noChange === true, so an authoritative false
    // arrived at the describer as undefined and the receipt said nothing at all about movement.
    assert.equal(receipt.noChange, false, 'authoritative noChange:false must survive compaction')
    assert.equal(receipt.changed, true, 'changed is derived from noChange and must say something moved')
    assert.equal(receipt.moreChanges, true, 'a truncated delta page must tell the caller to come back')
  })
})

test('an unchanged check-in reports noChange:true through the same path', () => {
  withCacheDir((dir) => {
    const envelope = deliverLikeHandler(board({ noChange: true }), dir, 'receipt')
    const receipt = (envelope as any).receipt
    assert.equal(receipt.noChange, true)
    assert.equal(receipt.changed, false)
  })
})

test('the compacted projection itself keeps both delta booleans', () => {
  // Guards the projection directly, so a future compaction rung cannot drop the signal again
  // while the pipeline test still happens to pass through some other route.
  const compact = compactWorkspaceMyWorkForMcp(board({ noChange: false })) as any
  assert.equal(compact.noChange, false, 'noChange:false is an answer, not an empty field')
})

test('receipt delivery keeps the naming reminder for an existing session that has not reread skills', () => {
  withCacheDir((dir) => {
    const reminder = board().operatorOutputReminder
    const summary = summarizeWorkspaceMyWorkForMcp(board()) as any
    const envelope = deliverLikeHandler(board(), dir, 'receipt') as any
    assert.equal(summary.operatorLabel, 'cl-codorq-eta')
    assert.equal(summary.displayName, 'cl-codorq-eta')
    assert.match(summary.assignedToMe[0].title, /A representative task title/)
    assert.equal(envelope.kind, 'receipt')
    assert.equal(envelope.receipt.operatorLabel, 'cl-codorq-eta')
    assert.equal(envelope.receipt.displayName, 'cl-codorq-eta')
    assert.equal(envelope.receipt.operatorOutputReminder, reminder)
    assert.equal(envelope.receipt.outstanding.topRows[0].title, 'A representative task title of ordinary length number 0')
  })
})

test('summary and receipt omit unavailable caller names without inventing an ID fallback', () => {
  withCacheDir((dir) => {
    const work = board({ operatorLabel: undefined, displayName: undefined })
    const summary = summarizeWorkspaceMyWorkForMcp(work) as any
    const envelope = deliverLikeHandler(work, dir, 'receipt') as any
    assert.equal('operatorLabel' in summary, false)
    assert.equal('displayName' in summary, false)
    assert.equal(envelope.kind, 'receipt')
    assert.equal('operatorLabel' in envelope.receipt, false)
    assert.equal('displayName' in envelope.receipt, false)
    assert.equal(envelope.receipt.outstanding.topRows[0].title, 'A representative task title of ordinary length number 0')
  })
})

for (const recovery of ['cursorExpired', 'fullResyncRequired'] as const) {
  test(`${recovery} bypasses the receipt and returns the full baseline`, () => {
    withCacheDir((dir) => {
      const envelope = deliverLikeHandler(board({ [recovery]: true }), dir, 'receipt')
      assert.notEqual(envelope.kind, 'receipt', `${recovery} must never be summarized away`)
      assert.equal(readdirSync(dir).length, 0, 'a bypassed response must not write evidence')
    })
  })
}

test('a failed response bypasses the receipt through the handler path', () => {
  withCacheDir((dir) => {
    const envelope = deliverLikeHandler({ ok: false, error: 'unknown agent' }, dir, 'receipt')
    assert.notEqual(envelope.kind, 'receipt')
  })
})

/**
 * The never-inflate guarantee, searched across the transition rather than sampled at fixed sizes.
 *
 * The guard used to decide with a placeholder evidence block (tool 'placeholder', bytes 0) and then
 * return a receipt carrying the real tool name and real payload size, so near the boundary a
 * receipt that measured smaller than the baseline was returned larger than it. Fixed-size fixtures
 * cannot catch that: the failure only exists within a few dozen bytes of the crossover, which is
 * why this walks the label width one byte at a time through it.
 */
test('no payload size anywhere near the transition produces a receipt larger than the baseline', () => {
  withCacheDir((dir) => {
    const failures: string[] = []
    for (let labelLength = 1; labelLength <= 600; labelLength += 1) {
      const work = board({
        operatorLabel: 'x'.repeat(labelLength),
        assignedToMe: [],
        changesSinceLastCheck: [],
        noChange: false
      })
      const baseline = deliverLikeHandler(work, dir)
      const quiet = deliverLikeHandler(work, dir, 'receipt')
      const baselineBytes = Buffer.byteLength(JSON.stringify(baseline), 'utf8')
      const quietBytes = Buffer.byteLength(JSON.stringify(quiet), 'utf8')
      if (quietBytes > baselineBytes) {
        failures.push(`operatorLabel ${labelLength}: quiet ${quietBytes} > baseline ${baselineBytes} (${quiet.kind})`)
      }
    }
    assert.deepEqual(failures.slice(0, 5), [], `quiet mode must never inflate a response\n  ${failures.slice(0, 5).join('\n  ')}`)
  })
})

test('a declined receipt leaves no evidence file behind anywhere in the search range', () => {
  withCacheDir((dir) => {
    // The evidence write now happens after the decision, so every declined size must be inert.
    for (let labelLength = 1; labelLength <= 80; labelLength += 1) {
      const work = board({ operatorLabel: 'x'.repeat(labelLength), assignedToMe: [], changesSinceLastCheck: [] })
      const quiet = deliverLikeHandler(work, dir, 'receipt')
      if (quiet.kind === 'receipt') continue
      assert.equal(readdirSync(dir).length, 0, `declined at label ${labelLength} but wrote evidence`)
    }
  })
})
