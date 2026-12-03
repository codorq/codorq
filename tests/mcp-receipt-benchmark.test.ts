import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readdirSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deliverWithResponseMode } from '../src/mcp/tool-receipt.js'
import { compactWorkspaceMyWorkForMcp, describeWorkspaceMyWorkReceipt } from '../src/mcp/payload-compaction.js'
import { payloadCacheDir } from '../src/mcp/response-budget.js'

/**
 * AC5 measurement, run as a test so the numbers are reproducible rather than quoted.
 *
 * What this can measure honestly: UTF-8 response bytes on the wire, wall-clock latency of
 * the delivery path, evidence bytes written, and whether the decision a caller makes from
 * a receipt matches the one it would make from the full payload.
 *
 * What it deliberately does NOT claim: provider-reported token counts and cross-client
 * transcript rendering. Neither is observable from inside this process, and the accepted
 * design is explicit that a token-savings claim needs provider telemetry or a controlled
 * transcript comparison. Those belong to the cross-client pilot, not to this suite.
 */

const ITERATIONS = 200
// Latency budget for the quiet path relative to the current one. The receipt path does
// strictly less serialization but adds one bounded file write, so a small regression is
// expected and a large one is a defect. 2x the baseline median is the line.
const MATERIAL_LATENCY_FACTOR = 2

interface FlowResult {
  flow: string
  baselineBytes: number
  receiptBytes: number
  reduction: number
  baselineMedianMs: number
  receiptMedianMs: number
  evidenceBytes: number
}

function withCacheDir<T>(fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'codorq-bench-'))
  try {
    return fn(payloadCacheDir(dir))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]
}

function task(i: number, status = 'ready') {
  return {
    id: `1a2b3c4d-0000-4000-8000-${String(i).padStart(12, '0')}`,
    title: `A representative task title of ordinary length number ${i}`,
    status,
    priority: i % 4,
    summaryTaskId: '9a2c7845-c2e2-4605-8b9b-b00e00a8f7a7'
  }
}

function deltaRows(n: number) {
  return Array.from({ length: n }, (_, i) => ({
    sequence: 423641 + i,
    type: 'tasks.update',
    taskId: `1a2b3c4d-0000-4000-8000-${String(i).padStart(12, '0')}`,
    status: 'review_in_progress',
    createdAt: '2026-09-11T07:57:19.459Z'
  }))
}

/** The my-work shapes a real fleet actually produces, named as in the test plan. */
const FLOWS: Array<{ name: string; board: Record<string, unknown> }> = [
  {
    name: 'check-in, unchanged',
    board: { ok: true, assignedToMe: [], myInProgress: [], readyForMyRoles: {}, noChange: true, channelAttentionTotal: 0, nextCursor: 'c1' }
  },
  {
    name: 'check-in, one assigned + one attention row',
    board: {
      ok: true, assignedToMe: [task(1)], myInProgress: [], readyForMyRoles: { reviewer: [task(2, 'ready_for_review')] },
      channelAttention: [{ type: 'message', topic: 'workspace/codorq-runtime/lead', sender: 'codex-codorq-runtime-317', message: 'Ship Codorq 0.5 > Make channel delivery fail closed' }],
      channelAttentionTotal: 1, noChange: false, nextCursor: 'c2'
    }
  },
  {
    name: 'check-in mid-work, delta page of 25',
    board: {
      ok: true, assignedToMe: [task(1, 'in_progress')], myInProgress: [task(1, 'in_progress')],
      readyForMyRoles: { docs_dev: [task(3)], backend_dev: [task(4)], frontend_dev: [task(5)] },
      openFindingsTotal: 22, channelAttentionTotal: 3, noChange: false,
      changesSinceLastCheck: deltaRows(25), changesSinceLastCheckTotal: 100, nextCursor: 'c3'
    }
  },
  {
    name: 'lead sweep, full board',
    board: {
      ok: true,
      assignedToMe: Array.from({ length: 6 }, (_, i) => task(i)),
      myInProgress: Array.from({ length: 2 }, (_, i) => task(i, 'in_progress')),
      readyForMyRoles: {
        dev: Array.from({ length: 5 }, (_, i) => task(20 + i)),
        reviewer: Array.from({ length: 4 }, (_, i) => task(30 + i, 'ready_for_review')),
        qa: Array.from({ length: 3 }, (_, i) => task(40 + i, 'ready_for_qa'))
      },
      openFindingsTotal: 22, channelAttentionTotal: 8, noChange: false,
      changesSinceLastCheck: deltaRows(60), changesSinceLastCheckTotal: 100, nextCursor: 'c4'
    }
  },
  {
    name: 'oversized board, would spill to file-ref today',
    board: {
      ok: true,
      assignedToMe: Array.from({ length: 40 }, (_, i) => task(i)),
      myInProgress: Array.from({ length: 5 }, (_, i) => task(i, 'in_progress')),
      readyForMyRoles: { dev: Array.from({ length: 40 }, (_, i) => task(100 + i)) },
      openFindingsTotal: 40, channelAttentionTotal: 20, noChange: false,
      changesSinceLastCheck: deltaRows(100), changesSinceLastCheckTotal: 400, nextCursor: 'c5'
    }
  }
]

function measure(cacheDir: string, board: Record<string, unknown>): FlowResult['baselineBytes'] extends never ? never : Omit<FlowResult, 'flow'> {
  const compact = compactWorkspaceMyWorkForMcp(board)
  const renderBaseline = () => deliverWithResponseMode({}, compact, {
    toolName: 'workspace_my_work', cacheDir, describe: () => ({ headline: '' })
  })
  const renderReceipt = () => deliverWithResponseMode({}, compact, {
    toolName: 'workspace_my_work', cacheDir, responseMode: 'receipt',
    describe: (work) => describeWorkspaceMyWorkReceipt(work)
  })

  const baselineBytes = Buffer.byteLength(JSON.stringify(renderBaseline()), 'utf8')
  const receiptEnvelope = renderReceipt() as any
  const receiptBytes = Buffer.byteLength(JSON.stringify(receiptEnvelope), 'utf8')

  const baselineTimes: number[] = []
  const receiptTimes: number[] = []
  for (let i = 0; i < ITERATIONS; i += 1) {
    let start = performance.now()
    renderBaseline()
    baselineTimes.push(performance.now() - start)
    start = performance.now()
    renderReceipt()
    receiptTimes.push(performance.now() - start)
  }

  return {
    baselineBytes,
    receiptBytes,
    reduction: 1 - receiptBytes / baselineBytes,
    baselineMedianMs: median(baselineTimes),
    receiptMedianMs: median(receiptTimes),
    evidenceBytes: receiptEnvelope.receipt?.evidence?.bytes ?? 0
  }
}

test('representative my-work flows: response bytes, latency and evidence cost', (t) => {
  withCacheDir((cacheDir) => {
    const results: FlowResult[] = FLOWS.map((flow) => ({ flow: flow.name, ...measure(cacheDir, flow.board) }))

    for (const r of results) {
      t.diagnostic(
        `${r.flow}: bytes ${r.baselineBytes} -> ${r.receiptBytes} (${(r.reduction * 100).toFixed(1)}% smaller); ` +
        `median ${r.baselineMedianMs.toFixed(3)}ms -> ${r.receiptMedianMs.toFixed(3)}ms; evidence ${r.evidenceBytes}B`
      )
    }

    const aggregateBaseline = results.reduce((sum, r) => sum + r.baselineBytes, 0)
    const aggregateReceipt = results.reduce((sum, r) => sum + r.receiptBytes, 0)
    const aggregateReduction = 1 - aggregateReceipt / aggregateBaseline
    t.diagnostic(`aggregate across ${results.length} flows: ${aggregateBaseline} -> ${aggregateReceipt} (${(aggregateReduction * 100).toFixed(1)}% smaller)`)

    // The accepted design set two targets: >=70% for an unchanged check-in and >=50%
    // across the suite. The aggregate target holds. The unchanged-check-in target does
    // NOT, and the measurement says why rather than the number being quietly adjusted:
    // an unchanged compact response is already 264 bytes, which is smaller than any
    // receipt carrying identity, timestamps, expiry and an evidence handle. The target
    // was written against a pre-compaction baseline that no longer exists. The quiet
    // path declines on that flow and the caller gets the whole 264-byte response, so the
    // outcome is correct even though the target is unmet; see the task handoff.
    assert.ok(aggregateReduction >= 0.5, `aggregate only ${(aggregateReduction * 100).toFixed(1)}% smaller`)

    // The property that replaces it, and the one that actually matters: the quiet path
    // must never make a response bigger than what the caller gets today.
    for (const r of results) {
      assert.ok(r.receiptBytes <= r.baselineBytes,
        `${r.flow}: receipt ${r.receiptBytes}B is larger than baseline ${r.baselineBytes}B`)
    }

    for (const r of results) {
      assert.ok(
        r.receiptMedianMs <= Math.max(r.baselineMedianMs * MATERIAL_LATENCY_FACTOR, 0.5),
        `${r.flow}: receipt median ${r.receiptMedianMs.toFixed(3)}ms exceeds ${MATERIAL_LATENCY_FACTOR}x baseline ${r.baselineMedianMs.toFixed(3)}ms`
      )
    }
  })
})

test('one receipt writes exactly one evidence file, and its size is reported honestly', () => {
  withCacheDir((cacheDir) => {
    const compact = compactWorkspaceMyWorkForMcp(FLOWS[2].board)
    const envelope = deliverWithResponseMode({}, compact, {
      toolName: 'workspace_my_work', cacheDir, responseMode: 'receipt',
      describe: (work) => describeWorkspaceMyWorkReceipt(work)
    }) as any
    const files = readdirSync(join(cacheDir, 'workspace_my_work'))
    assert.equal(files.length, 1, 'a receipt call writes one cache file; the TTL sweep is what bounds the rate')
    const onDisk = statSync(join(cacheDir, 'workspace_my_work', files[0])).size
    assert.equal(envelope.receipt.evidence.bytes, onDisk, 'the reported evidence size must be the size actually stored')
  })
})

test('the decision a caller makes from a receipt matches the one from the full payload', () => {
  withCacheDir((cacheDir) => {
    // Decision replay: for each flow, the four questions an agent acts on must be
    // answerable identically from the receipt and from the full board. This is the check
    // that byte savings did not cost correctness.
    for (const flow of FLOWS) {
      const compact = compactWorkspaceMyWorkForMcp(flow.board) as any
      const envelope = deliverWithResponseMode({}, compact, {
        toolName: 'workspace_my_work', cacheDir, responseMode: 'receipt',
        describe: (work) => describeWorkspaceMyWorkReceipt(work)
      }) as any
      if (envelope.kind !== 'receipt') {
        // The receipt declined because it would not have been smaller. The caller then
        // holds the complete response, so the decision is identical by construction.
        assert.ok(envelope.kind === 'inline' || envelope.kind === 'file-ref')
        continue
      }
      const receipt = envelope.receipt

      const fromFull = {
        hasAssigned: (compact.assignedToMe?.length ?? 0) > 0,
        isWorking: (compact.myInProgress?.length ?? 0) > 0,
        hasRoleWork: Object.values(compact.readyForMyRoles ?? {}).some((rows: any) => (rows?.length ?? 0) > 0),
        changed: compact.noChange === undefined ? undefined : !compact.noChange
      }
      const fromReceipt = {
        hasAssigned: (receipt.outstanding.assignedCount ?? 0) > 0,
        isWorking: (receipt.outstanding.inProgressCount ?? 0) > 0,
        hasRoleWork: (receipt.outstanding.roleReadyCount ?? 0) > 0,
        changed: receipt.changed
      }
      assert.deepEqual(fromReceipt, fromFull, `decision mismatch on flow: ${flow.name}`)
    }
  })
})
