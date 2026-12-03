import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, readdirSync, statSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  RECEIPT_HARD_CEILING_BYTES,
  RECEIPT_SCHEMA_VERSION,
  buildToolReceipt,
  deliverWithResponseMode,
  enforceReceiptByteCeiling,
  mustBypassReceipt,
  storeReceiptEvidence
} from '../src/mcp/tool-receipt.js'
import { describeWorkspaceMyWorkReceipt } from '../src/mcp/payload-compaction.js'
import { payloadCacheDir, sweepPayloadCache } from '../src/mcp/response-budget.js'
import { utimesSync } from 'node:fs'

function withCacheDir<T>(fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'codorq-receipt-'))
  try {
    return fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function myWork(overrides: Record<string, unknown> = {}) {
  return {
    ok: true,
    assignedToMe: [
      { id: 'task-1', title: 'Implement quiet MCP receipts', status: 'in_progress', priority: 1 },
      { id: 'task-2', title: 'Something else entirely', status: 'ready', priority: 2 }
    ],
    myInProgress: [
      { id: 'task-1', title: 'Implement quiet MCP receipts', status: 'in_progress', priority: 1 }
    ],
    myBlocked: [],
    readyForMyRoles: { reviewer: [{ id: 'task-9' }], qa: [{ id: 'task-8' }, { id: 'task-7' }] },
    channelAttentionTotal: 3,
    openFindingsTotal: 2,
    nextCursor: 'opaque-cursor',
    ...overrides
  }
}

/**
 * A board large enough that a receipt is actually smaller than the default response.
 * The quiet path declines on small boards by design, so a fixture that is too small
 * tests the fallback rather than the receipt.
 */
function bigBoard(overrides: Record<string, unknown> = {}) {
  return myWork({
    assignedToMe: Array.from({ length: 10 }, (_, i) => ({
      id: `1a2b3c4d-0000-4000-8000-${String(i).padStart(12, '0')}`,
      title: `A representative task title of ordinary length number ${i}`,
      status: 'ready', priority: 1, summaryTaskId: '9a2c7845-c2e2-4605-8b9b-b00e00a8f7a7'
    })),
    changesSinceLastCheck: Array.from({ length: 40 }, (_, i) => ({
      sequence: 423641 + i, type: 'tasks.update',
      taskId: `1a2b3c4d-0000-4000-8000-${String(i).padStart(12, '0')}`,
      status: 'review_in_progress', createdAt: '2026-09-11T07:57:19.459Z'
    })),
    ...overrides
  })
}

test('the default mode is byte-for-byte what callers get today', () => {
  withCacheDir((dir) => {
    const full = myWork()
    const withoutMode = deliverWithResponseMode({ summary: true }, full, {
      toolName: 'workspace_my_work', cacheDir: dir, describe: () => ({ headline: 'unused' })
    })
    assert.equal(withoutMode.kind, 'inline')
    assert.deepEqual((withoutMode as any).data, full, 'an omitted mode must not change the payload')
    assert.equal(readdirSync(dir).length, 0, 'no evidence file is written when no receipt was asked for')
  })
})

test('receipt mode returns bounded semantics instead of the payload', () => {
  withCacheDir((dir) => {
    const full = bigBoard()
    const envelope = deliverWithResponseMode({ summary: true }, full, {
      toolName: 'workspace_my_work',
      cacheDir: dir,
      responseMode: 'receipt',
      describe: (work) => describeWorkspaceMyWorkReceipt(work)
    })
    assert.equal(envelope.kind, 'receipt')
    const receipt = (envelope as any).receipt
    assert.equal(receipt.schemaVersion, RECEIPT_SCHEMA_VERSION)
    assert.equal(receipt.tool, 'workspace_my_work')
    assert.match(receipt.headline, /10 assigned; 1 in progress; 3 role-ready; 3 attention/)
    assert.equal(receipt.outstanding.assignedCount, 10)
    assert.equal(receipt.outstanding.roleReadyCount, 3, 'role-ready counts rows across every role lane')
    assert.ok(receipt.refs.full, 'a receipt names the concrete call that returns the full read')
    assert.ok(receipt.expiresAt)
  })
})

test('a receipt is only issued alongside durable evidence of the payload it replaced', () => {
  withCacheDir((dir) => {
    const full = bigBoard()
    const envelope = deliverWithResponseMode({}, full, {
      toolName: 'workspace_my_work',
      cacheDir: dir,
      responseMode: 'receipt',
      describe: (work) => describeWorkspaceMyWorkReceipt(work)
    })
    const evidence = (envelope as any).receipt.evidence
    assert.ok(evidence?.payloadId, 'compact mode must never lose the payload')
    assert.equal(evidence.tool, 'workspace_my_work')
    assert.ok(evidence.bytes > 0)

    const stored = JSON.parse(readFileSync(join(dir, 'workspace_my_work', `${evidence.payloadId}.json`), 'utf-8'))
    assert.deepEqual(stored, full, 'the stored evidence is the whole payload, not the summary')
  })
})

test('the evidence handle is opaque and never leaks a filesystem path', () => {
  withCacheDir((dir) => {
    const envelope = deliverWithResponseMode({}, bigBoard(), {
      toolName: 'workspace_my_work',
      cacheDir: dir,
      responseMode: 'receipt',
      describe: (work) => describeWorkspaceMyWorkReceipt(work)
    })
    const serialized = JSON.stringify(envelope)
    assert.doesNotMatch(serialized, /\//, 'a remote client must not receive a local absolute path')
    assert.ok(!serialized.includes(dir))
  })
})

test('evidence is written with owner-only permissions', () => {
  withCacheDir((dir) => {
    const evidence = storeReceiptEvidence({ secret: 'usage' }, { toolName: 'task_get', cacheDir: dir })
    const mode = statSync(join(dir, 'task_get', `${evidence.payloadId}.json`)).mode & 0o777
    assert.equal(mode, 0o600)
  })
})

test('a failure is never reduced to a receipt', () => {
  withCacheDir((dir) => {
    const failure = { ok: false, errorCode: 'agent_family_paused', message: 'family claude is paused' }
    const envelope = deliverWithResponseMode({}, failure, {
      toolName: 'workspace_my_work', cacheDir: dir, responseMode: 'receipt',
      describe: () => ({ headline: 'should not be used' })
    })
    assert.equal(envelope.kind, 'inline')
    assert.deepEqual((envelope as any).data, failure, 'an agent must read a refusal in full')
  })
})

test('warnings and reconnect signals also bypass the receipt path', () => {
  assert.equal(mustBypassReceipt({ ok: true, warnings: ['worktree discipline warning'] }), true)
  assert.equal(mustBypassReceipt({ ok: true, reconnectRequired: true }), true)
  assert.equal(mustBypassReceipt({ ok: true, error: 'boom' }), true)
  assert.equal(mustBypassReceipt({ ok: true, warnings: [] }), false, 'an empty warning list is not a warning')
  assert.equal(mustBypassReceipt({ ok: true }), false)
  assert.equal(mustBypassReceipt(null), true)
  assert.equal(mustBypassReceipt('string payload'), true)
})

test('inline mode forces the payload back regardless of size', () => {
  withCacheDir((dir) => {
    const huge = { ok: true, rows: Array.from({ length: 4000 }, (_, i) => ({ i, text: 'x'.repeat(40) })) }
    const envelope = deliverWithResponseMode({}, huge, {
      toolName: 'workspace_bootstrap', cacheDir: dir, responseMode: 'inline',
      describe: () => ({ headline: 'unused' })
    })
    assert.equal(envelope.kind, 'inline', 'explicit diagnosis must not be spilled to a file-ref')
    assert.equal((envelope as any).data, huge)
  })
})

test('file-ref mode keeps the existing overflow behaviour for an oversized payload', () => {
  withCacheDir((dir) => {
    const huge = { ok: true, rows: Array.from({ length: 4000 }, (_, i) => ({ i, text: 'x'.repeat(40) })) }
    const envelope = deliverWithResponseMode({ rowCount: 4000 }, huge, {
      toolName: 'workspace_bootstrap', cacheDir: dir, responseMode: 'file-ref',
      describe: () => ({ headline: 'unused' })
    })
    assert.equal(envelope.kind, 'file-ref')
    assert.ok((envelope as any).cachedPath)
  })
})

test('a receipt is materially smaller than the payload it replaces', (t) => {
  // AC5 in the form a test can carry it: transcript-visible bytes of the quiet path
  // against what the same call returns today, measured through the real projection on a
  // board shaped like a live one (an assigned task, three role lanes, an open finding,
  // one attention row, and a delta page). Latency is not compared here: the receipt path
  // does strictly less serialization plus one bounded file write.
  withCacheDir((dir) => {
    const board = myWork({
      readyForMyRoles: {
        docs_dev: [{ id: 'd971e3c9', title: 'Write and validate the 0.5 first-run Quick Start', status: 'ready', priority: 1 }],
        backend_dev: [{ id: '09327032', title: 'The MCP transport stalls for minutes at a time', status: 'ready', priority: 1 }],
        frontend_dev: [{ id: '4bcd579d', title: 'Global workspace scope picker and breadcrumb row', status: 'ready', priority: 1 }]
      },
      openFindings: [{
        id: '0b5a3ad7', taskId: '706f7f46', taskTitle: 'Expose agent-family availability and capacity recovery in Admin',
        severity: 'medium', category: 'test_gap', status: 'open',
        title: 'AC7 and browser test plan lack candidate-specific interaction coverage'
      }],
      channelAttention: [{
        type: 'message', topic: 'workspace/codorq-runtime/lead', sender: 'codex-codorq-runtime-317',
        message: 'Implement planned-restart drain, durable fleet manifest, and deterministic post-boot rebind'
      }],
      changesSinceLastCheck: Array.from({ length: 25 }, (_, i) => ({
        sequence: 423641 + i, type: 'tasks.update', taskId: '4b15c039-5bdd-4b99-a59e-0979797cf0f3',
        status: 'review_in_progress', createdAt: '2026-09-11T07:57:19.459Z'
      })),
      changesSinceLastCheckTotal: 100
    })
    const render = (envelope: unknown) => Buffer.byteLength(JSON.stringify(envelope, null, 2), 'utf8')
    const todayBytes = render(deliverWithResponseMode({}, board, {
      toolName: 'workspace_my_work', cacheDir: dir, describe: () => ({ headline: '' })
    }))
    const receiptBytes = render(deliverWithResponseMode({}, board, {
      toolName: 'workspace_my_work', cacheDir: dir, responseMode: 'receipt',
      describe: (work) => describeWorkspaceMyWorkReceipt(work)
    }))
    const reduction = 1 - receiptBytes / todayBytes
    t.diagnostic(`workspace_my_work transcript bytes: today=${todayBytes} receipt=${receiptBytes} reduction=${(reduction * 100).toFixed(1)}%`)
    assert.ok(reduction >= 0.7, `expected >=70% fewer transcript bytes, got ${(reduction * 100).toFixed(1)}%`)
  })
})

test('the receipt states zero rather than omitting an empty queue', () => {
  const described = describeWorkspaceMyWorkReceipt({
    ok: true, assignedToMe: [], myInProgress: [], readyForMyRoles: {}, channelAttentionTotal: 0
  })
  assert.match(described.headline, /0 assigned; 0 in progress; 0 role-ready; 0 attention/)
  assert.equal(described.outstanding.assignedCount, 0, 'an explicit zero is not the same as unknown')
})

test('top rows are capped and the receipt says when it truncated them', () => {
  const described = describeWorkspaceMyWorkReceipt(myWork({
    assignedToMe: Array.from({ length: 9 }, (_, i) => ({ id: `t-${i}`, title: `Task ${i}`, status: 'ready', priority: 2 })),
    myInProgress: []
  }))
  assert.equal((described.outstanding.topRows as unknown[]).length, 5)
  assert.equal(described.outstanding.topRowsComplete, false, 'silent truncation is the failure mode this flag exists for')
})

test('buildToolReceipt stamps version, identity and expiry', () => {
  const now = new Date('2026-09-11T12:00:00.000Z')
  const receipt = buildToolReceipt({ toolName: 'task_get', headline: '1 task', now, ttlSeconds: 3600 })
  assert.equal(receipt.schemaVersion, RECEIPT_SCHEMA_VERSION)
  assert.match(receipt.id, /^task_get_[0-9a-f]{8}$/)
  assert.equal(receipt.generatedAt, '2026-09-11T12:00:00.000Z')
  assert.equal(receipt.expiresAt, '2026-09-11T13:00:00.000Z')
})

// --- Byte ceiling (finding de755abc) ---

test('a pathological title cannot inflate the receipt past its ceiling', () => {
  withCacheDir((dir) => {
    const poison = 'x'.repeat(200_000)
    const envelope = deliverWithResponseMode({}, myWork({
      assignedToMe: [{ id: 'task-1', title: poison, displayRef: poison, status: 'ready', priority: 1 }],
      myInProgress: []
    }), {
      toolName: 'workspace_my_work', cacheDir: dir, responseMode: 'receipt',
      // An unbounded budget keeps the baseline inline, so the receipt is the branch under
      // test. With the default budget this payload spills to a small file-ref envelope and
      // the receipt correctly declines, which would test the fallback instead.
      budget: Number.MAX_SAFE_INTEGER,
      describe: (work) => describeWorkspaceMyWorkReceipt(work)
    })
    const receipt = (envelope as any).receipt
    const bytes = Buffer.byteLength(JSON.stringify(receipt), 'utf8')
    assert.ok(bytes <= RECEIPT_HARD_CEILING_BYTES, `receipt was ${bytes} bytes, ceiling is ${RECEIPT_HARD_CEILING_BYTES}`)
    assert.equal(receipt.truncatedForCeiling, true, 'a clipped receipt must say so')
    assert.equal(receipt.outstanding.topRowsComplete, false)
    assert.equal(receipt.outstanding.assignedCount, 1, 'the counts survive whatever the rows cost')
  })
})

test('the ceiling is measured on the serialized envelope, and reported', () => {
  const receipt = buildToolReceipt({
    toolName: 'workspace_my_work',
    headline: '1 assigned',
    outstanding: { topRows: [{ id: 't1', title: 'y'.repeat(5000) }], topRowsComplete: true, assignedCount: 1 }
  })
  assert.ok(typeof receipt.receiptBytes === 'number')
  assert.equal(receipt.receiptBytes, Buffer.byteLength(JSON.stringify(receipt), 'utf8'),
    'the reported size must be the size of what was actually returned')
  assert.ok(receipt.receiptBytes! <= RECEIPT_HARD_CEILING_BYTES)
})

test('rows are dropped only after clipping, and counts are never sacrificed', () => {
  const rows = Array.from({ length: 5 }, (_, i) => ({ id: `t-${i}`, title: 'z'.repeat(600) }))
  const fitted = enforceReceiptByteCeiling({
    schemaVersion: 1, id: 'x_1', tool: 'workspace_my_work', generatedAt: 'now',
    headline: '5 assigned; 0 in progress', expiresAt: 'later',
    outstanding: { assignedCount: 5, inProgressCount: 0, topRows: rows, topRowsComplete: true }
  }, 700)
  assert.ok(Buffer.byteLength(JSON.stringify(fitted), 'utf8') <= 700)
  assert.equal(fitted.outstanding!.assignedCount, 5, 'the count is the part a caller decides on')
  assert.equal(fitted.outstanding!.topRowsComplete, false)
  assert.ok((fitted.outstanding!.topRows as unknown[]).length < 5)
})

test('an ordinary board stays near the common-case target', () => {
  withCacheDir((dir) => {
    const envelope = deliverWithResponseMode({}, bigBoard(), {
      toolName: 'workspace_my_work', cacheDir: dir, responseMode: 'receipt',
      describe: (work) => describeWorkspaceMyWorkReceipt(work)
    })
    const receipt = (envelope as any).receipt
    assert.ok(receipt.receiptBytes <= RECEIPT_HARD_CEILING_BYTES)
    assert.ok(!receipt.truncatedForCeiling, 'a normal board should not need clipping')
  })
})

// --- Cursor continuation contract (finding 668e5fe5) ---

test('the receipt carries the delta signals a caller cannot act without', () => {
  const described = describeWorkspaceMyWorkReceipt(myWork({ noChange: false, moreChanges: true }))
  assert.equal(described.noChange, false)
  assert.equal(described.changed, true, 'changed is derived from the real noChange contract')
  assert.equal(described.moreChanges, true, 'stopping after one page of a longer delta loses events')
})

test('an unchanged check-in is reported as unchanged, not as unknown', () => {
  const described = describeWorkspaceMyWorkReceipt(myWork({ noChange: true }))
  assert.equal(described.noChange, true)
  assert.equal(described.changed, false)
})

test('a refused cursor is never reduced to a receipt', () => {
  withCacheDir((dir) => {
    for (const recovery of [{ cursorExpired: true }, { fullResyncRequired: true }]) {
      const full = myWork(recovery)
      const envelope = deliverWithResponseMode({}, full, {
        toolName: 'workspace_my_work', cacheDir: dir, responseMode: 'receipt',
        describe: (work) => describeWorkspaceMyWorkReceipt(work)
      })
      assert.equal(envelope.kind, 'inline',
        'the resync baseline is exactly what a summary would withhold')
      assert.deepEqual((envelope as any).data, full)
    }
  })
})

test('mustBypassReceipt treats recovery-required reads as unsummarisable', () => {
  assert.equal(mustBypassReceipt({ ok: true, cursorExpired: true }), true)
  assert.equal(mustBypassReceipt({ ok: true, fullResyncRequired: true }), true)
  assert.equal(mustBypassReceipt({ ok: true, moreChanges: true }), false, 'a longer delta is still summarisable')
})

// --- Retention (finding 718a0dd4) ---

test('receipt evidence lands in the directory the TTL sweep actually walks', () => {
  withCacheDir((dataDir) => {
    // The bug this pins: writers used <dataDir>/.codorq/payload-cache while the sweep
    // walked <dataDir>/payload-cache, so nothing written was ever swept by the TTL the
    // docs advertise. One resolver is what makes the promise checkable.
    const cacheDir = payloadCacheDir(dataDir)
    const evidence = storeReceiptEvidence({ ok: true, rows: [1, 2, 3] }, {
      toolName: 'workspace_my_work', cacheDir
    })
    const evidencePath = join(cacheDir, 'workspace_my_work', `${evidence.payloadId}.json`)
    assert.ok(statSync(evidencePath).isFile(), 'evidence must exist where it was written')

    const fresh = sweepPayloadCache(cacheDir, 3600)
    assert.equal(fresh.swept, 0, 'a fresh payload is inside its TTL')
    assert.equal(fresh.kept, 1)

    const longAgo = new Date(Date.now() - 48 * 3600 * 1000)
    utimesSync(evidencePath, longAgo, longAgo)
    const aged = sweepPayloadCache(cacheDir, 3600)
    assert.equal(aged.swept, 1, 'an aged payload must be removed by the advertised sweep')
    assert.equal(existsSync(evidencePath), false)
  })
})

test('the cache path resolver is the single source both writers and sweeps use', () => {
  assert.equal(payloadCacheDir('/tmp/example'), join('/tmp/example', 'payload-cache'))
  assert.ok(!payloadCacheDir('/tmp/example').includes('.codorq'),
    'the extra nesting is what split writers from the sweep')
})
