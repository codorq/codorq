import assert from 'node:assert/strict'
import test from 'node:test'
import { applyBulkContextPolicy, bulkContextPolicyDeps, getBulkContextPolicy, patchBulkContextMode, type BulkContextPolicyDeps, type BulkContextRow } from '../src/core/workspace-context-policy-bulk.js'
import type { WorkspacesDeps } from '../src/core/workspaces.js'

function fixture(raws: Array<string | null> = [null, '{}', '{}']) {
  const rows: BulkContextRow[] = raws.map((metadataJson, index) => ({ id: `ws-${index}`, title: `Workspace ${index}`, status: 'active', metadataJson }))
  const writes: string[] = []
  const hooks: string[] = []
  const deps: BulkContextPolicyDeps = {
    namespace: 'work',
    readRows: async () => rows.map(row => ({ ...row })),
    compareAndSwap: async (row, next) => {
      const target = rows.find(value => value.id === row.id)
      if (!target || target.metadataJson !== row.metadataJson) return 0
      writes.push(row.id)
      target.metadataJson = next
      return 1
    },
    invalidate: row => { hooks.push(`cache:${row.id}`) },
    publish: row => { hooks.push(`event:${row.id}`) },
    log: row => { hooks.push(`log:${row.id}`) }
  }
  const apply = async (mode = 'automatic') => applyBulkContextPolicy(deps, { mode, expectedRevision: (await getBulkContextPolicy(deps)).revision })
  return { deps, rows, writes, hooks, apply }
}

test('bulk mode changes only explicit modes and preserves sparse/unknown raw values in all three modes', () => {
  for (const mode of ['automatic', 'advisory', 'disabled'] as const) {
    const before = { unrelated: { list: [1, null, 'keep'] }, contextPolicy: { enabled: false, softPct: 64, hardWallRecovery: false, future: { keep: true }, families: { codex: { mode: 'disabled', softPct: 70, future: [2] }, claude: { waitingCompactPct: 77 }, futureClient: { mode: 'future' } } } }
    const actual = JSON.parse(patchBulkContextMode(JSON.stringify(before), mode))
    const expected = { ...before, contextPolicy: { ...before.contextPolicy, mode, families: { ...before.contextPolicy.families, codex: { ...before.contextPolicy.families.codex, mode } } } }
    assert.deepEqual(actual, expected)
    assert.deepEqual(JSON.parse(patchBulkContextMode(null, mode)), { contextPolicy: { mode } })
  }
})

test('bulk raw patch rejects malformed roots and known containers without repairing them', () => {
  for (const raw of ['null', '[]', 'true', '1', '"scalar"', '{', '{"contextPolicy":null}', '{"contextPolicy":{"families":[]}}', '{"contextPolicy":{"families":{"codex":null}}}', '{"contextPolicy":{"softPct":99}}']) {
    assert.throws(() => patchBulkContextMode(raw, 'automatic'), raw)
  }
  assert.equal(patchBulkContextMode(' { "contextPolicy": { "mode": "advisory" } } ', 'advisory'), ' { "contextPolicy": { "mode": "advisory" } } ')
})

test('bulk aggregate covers all five statuses, mixed families and namespace-bound raw revisions', async () => {
  const f = fixture(['{}', '{}', '{}', '{}', '{"contextPolicy":{"families":{"codex":{"mode":"disabled"}}}}'])
  f.rows.forEach((row, index) => { row.status = (['active', 'idle', 'paused', 'draining', 'archived'] as const)[index] })
  const summary = await getBulkContextPolicy(f.deps)
  assert.equal(summary.count, 5)
  assert.equal(summary.inactiveCount, 4)
  assert.equal(summary.mixed, true)
  assert.equal(summary.uniformMode, null)
  assert.equal(summary.targets[4].effective?.codex, 'disabled')
  const otherNamespace = await getBulkContextPolicy({ ...f.deps, namespace: 'other' })
  assert.notEqual(otherNamespace.revision, summary.revision)
  f.rows[0].metadataJson = ' {} '
  assert.notEqual((await getBulkContextPolicy(f.deps)).revision, summary.revision)
  f.rows[0].metadataJson = null
  assert.notEqual((await getBulkContextPolicy(f.deps)).revision, summary.revision)
})

test('bulk preflight is zero-write for every invalid row and refuses stale membership or forged body actor', async () => {
  const f = fixture(['{}', 'null', '{'])
  const result = await f.apply()
  assert.equal(result.outcome, 'preflight_failed')
  assert.deepEqual(result.results.map(row => row.outcome), ['not_attempted', 'failed', 'failed'])
  assert.deepEqual(f.writes, [])
  const revision = (await getBulkContextPolicy(f.deps)).revision
  await assert.rejects(applyBulkContextPolicy(f.deps, { mode: 'automatic', expectedRevision: revision, actor: 'operator' }), /Expected only/)
  f.rows.pop()
  await assert.rejects(applyBulkContextPolicy(f.deps, { mode: 'automatic', expectedRevision: revision }), /changed/)
  await assert.rejects(applyBulkContextPolicy({ ...f.deps, namespace: 'other' }, { mode: 'automatic', expectedRevision: revision }), /changed/)
  assert.deepEqual(f.writes, [])
})

test('bulk verifies every write and hook in order, then repeated apply is a no-op', async () => {
  const f = fixture()
  const result = await f.apply()
  assert.equal(result.outcome, 'complete')
  assert.deepEqual(result.results.map(row => [row.outcome, row.writeState]), [['applied', 'committed'], ['applied', 'committed'], ['applied', 'committed']])
  assert.deepEqual(f.hooks, f.rows.flatMap(row => [`cache:${row.id}`, `event:${row.id}`, `log:${row.id}`]))
  const again = await f.apply()
  assert.equal(again.outcome, 'complete')
  assert.ok(again.results.every(row => row.outcome === 'unchanged' && row.writeState === 'not_written'))
  assert.equal(f.writes.length, 3)
  assert.equal(f.hooks.length, 9)
})

for (const position of [0, 1]) {
  test(`bulk CAS conflict at row ${position} stops the unattempted tail without retry`, async () => {
    const f = fixture()
    const cas = f.deps.compareAndSwap
    f.deps.compareAndSwap = async (row, next) => row.id === `ws-${position}` ? 0 : cas(row, next)
    const result = await f.apply()
    assert.equal(result.outcome, 'partial')
    assert.equal(result.results[position].outcome, 'failed')
    assert.equal(result.results[position].writeState, 'not_written')
    assert.ok(result.results.slice(position + 1).every(row => row.outcome === 'not_attempted'))
    assert.equal(f.writes.length, position)
  })
}

for (const hook of ['invalidate', 'publish', 'log'] as const) {
  test(`bulk committed ${hook} failure is unknown and preserves the write before stopping`, async () => {
    const f = fixture()
    f.deps[hook] = () => { throw new Error('injected postcommit failure') }
    const result = await f.apply()
    assert.equal(result.outcome, 'partial')
    assert.deepEqual(result.results.map(row => [row.outcome, row.writeState]), [['unknown', 'committed'], ['not_attempted', 'not_written'], ['not_attempted', 'not_written']])
    assert.equal(JSON.parse(f.rows[0].metadataJson!).contextPolicy.mode, 'automatic')
    assert.deepEqual(f.writes, ['ws-0'])
  })
}

test('bulk uncertain commit acknowledgement never claims zero writes or retries', async () => {
  const f = fixture()
  let calls = 0
  f.deps.compareAndSwap = async () => { calls += 1; throw new Error('connection lost') }
  const result = await f.apply()
  assert.equal(result.results[0].writeState, 'unknown')
  assert.equal(result.results[0].outcome, 'unknown')
  assert.equal(calls, 1)
  assert.ok(result.results.slice(1).every(row => row.outcome === 'not_attempted'))
})

test('bulk readback mismatch retains committed truth and membership drift cannot be all-success', async () => {
  const f = fixture()
  const cas = f.deps.compareAndSwap
  f.deps.compareAndSwap = async (row, next) => { const count = await cas(row, next); f.rows[0].metadataJson = '{}'; return count }
  const mismatch = await f.apply()
  assert.equal(mismatch.results[0].outcome, 'unknown')
  assert.equal(mismatch.results[0].writeState, 'committed')
  assert.equal(mismatch.results[0].stage, 'readback')
  const g = fixture(['{}'])
  g.deps.log = () => { g.rows.push({ id: 'new', title: 'New', status: 'active', metadataJson: '{}' }) }
  const drift = await g.apply()
  assert.equal(drift.outcome, 'partial')
  assert.deepEqual(g.writes, ['ws-0'])
})

test('empty bulk target is explicit and performs no writes', async () => {
  const f = fixture([])
  assert.equal((await getBulkContextPolicy(f.deps)).count, 0)
  assert.deepEqual((await f.apply()).results, [])
  assert.deepEqual(f.writes, [])
})

test('bulk adapter predicates bind exact NULL/text, existing id/namespace and affected-row acknowledgement', async () => {
  // Driver contract fixture only; does not qualify either real database engine.
  for (const engine of ['sqlite', 'postgres'] as const) {
    for (const raw of [null, ' {} ']) {
      const calls: Array<{ sql: string; args: unknown[] }> = []
      const adapter = {
        engine,
        requireSqlite: () => ({ prepare: (sql: string) => ({ run: (...args: unknown[]) => { calls.push({ sql, args }); return { changes: 1 } } }) }),
        requirePostgres: () => ({ query: async (sql: string, args: unknown[]) => { calls.push({ sql, args }); return { rowCount: 1 } } })
      } as unknown as WorkspacesDeps['adapter']
      const deps = bulkContextPolicyDeps({ adapter, namespace: 'private', invalidateCaches() {}, publishLiveEvent() {}, logEvent() {} } as unknown as WorkspacesDeps)
      assert.equal(await deps.compareAndSwap({ id: 'one', title: 'One', status: 'paused', metadataJson: raw }, '{"new":1}'), 1)
      assert.match(calls[0].sql, /UPDATE workspaces SET metadata_json/)
      assert.match(calls[0].sql, /WHERE id = .* AND namespace = /)
      assert.deepEqual(calls[0].args.slice(2, 4), ['one', 'private'])
      if (engine === 'postgres') {
        assert.match(calls[0].sql, /metadata_json IS NOT DISTINCT FROM \$5::text/)
        assert.equal(calls[0].args[4], raw)
      } else if (raw === null) {
        assert.match(calls[0].sql, /metadata_json IS NULL/)
        assert.equal(calls[0].args.length, 4)
      } else {
        assert.match(calls[0].sql, /metadata_json = \?/)
        assert.equal(calls[0].args[4], raw)
      }
    }
  }
})


test('bulk mode operation covers Manual and Off without a hidden global override', async () => {
  const f = fixture(['{}'])
  for (const mode of ['automatic', 'advisory', 'disabled']) {
    assert.equal((await f.apply(mode)).outcome, 'complete')
    assert.ok(Object.values((await getBulkContextPolicy(f.deps)).targets[0].effective!).every(value => value === mode))
  }
  f.rows.push({ id: 'future', title: 'Future', status: 'active', metadataJson: '{}' })
  assert.equal((await getBulkContextPolicy(f.deps)).targets[1].effective?.codex, 'advisory')
})

test('bulk malformed JSON diagnostics do not disclose unrelated raw metadata', async () => {
  const f = fixture(['{"secret":"PRIVATE_SENTINEL",'])
  assert.doesNotMatch(JSON.stringify(await getBulkContextPolicy(f.deps)), /PRIVATE_SENTINEL/)
  assert.doesNotMatch(JSON.stringify(await f.apply()), /PRIVATE_SENTINEL/)
  assert.deepEqual(f.writes, [])
})

test('bulk PostgreSQL missing row-count acknowledgement remains unknown with no retry', async () => {
  const f = fixture()
  let calls = 0
  const adapter = { engine: 'postgres', requirePostgres: () => ({ query: async () => { calls += 1; return { rowCount: null } } }) } as unknown as WorkspacesDeps['adapter']
  const storage = bulkContextPolicyDeps({ adapter, namespace: 'work' } as WorkspacesDeps)
  f.deps.compareAndSwap = storage.compareAndSwap
  const result = await f.apply()
  assert.equal(result.results[0].writeState, 'unknown')
  assert.equal(result.results[0].outcome, 'unknown')
  assert.equal(calls, 1)
})
