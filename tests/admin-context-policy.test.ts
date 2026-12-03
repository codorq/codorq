import test, { type TestContext } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { startWebServer } from '../src/web/server.js'
import { createServer } from 'node:net'
import { DEFAULT_CONTEXT_POLICY, resolveContextPolicy, resolveFamilyContextPolicy, validateContextPolicyInput } from '../src/core/context-policy.js'
import { createTestMemoryDb, buildTestMemoryConfig } from './support/memory-db.js'

// Task 613efd11: the operator edits the per-workspace context policy from Admin. The API must show
// the effective policy, persist edits into workspace.metadata.contextPolicy, keep legacy values,
// and reject anything the runtime would otherwise silently fall back from.

// startWebServer on this base still maps port 0 to the default port; reserve a free one the way the
// other web API tests do until the port-race migration (d2b94b82) lands.
async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address()
      const port = typeof address === 'object' && address ? address.port : 0
      srv.close((err) => (err ? reject(err) : resolve(port)))
    })
  })
}

async function setup(ctx: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'codorq-398-composed-admin-'))
  // startWebServer calls loadConfig even with an injected DB. Bind every output
  // root before that call and restore only the exact environment keys owned here.
  const environment = { NODE_ENV: 'test', CODORQ_DIR: root, CODORQ_DB_ENGINE: 'sqlite', CODORQ_NAMESPACE: 'work',
    CODORQ_EVENTS_ENABLED: 'false', CODORQ_EVENTS_DIR: join(root, 'events'),
    CODORQ_LOGGING_ENABLED: 'false', CODORQ_LOGGING_DIR: join(root, 'logs'),
    CODORQ_SNAPSHOTS_DIR: join(root, 'snapshots'), CODORQ_SCHEDULER_DISABLED: 'true', CODORQ_SEMANTIC_ENABLED: 'false' }
  const previous = new Map(Object.keys(environment).map(key => [key, process.env[key]]))
  Object.assign(process.env, environment)
  ctx.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  let db: Awaited<ReturnType<typeof createTestMemoryDb>> | undefined
  let service: MemoryService | undefined
  ctx.after(async () => {
    try { await service?.close() } finally {
      try { await db?.close() } finally { rmSync(root, { recursive: true, force: true }) }
    }
  })
  const config = buildTestMemoryConfig({ dbEngine: 'sqlite', dbPath: ':memory:', dataDir: root,
    memoryDir: join(root, 'memory'), longTermMemoryPath: join(root, 'MEMORY.md'),
    events: { enabled: false, dir: join(root, 'events') }, snapshots: { dir: join(root, 'snapshots') } })
  db = await createTestMemoryDb(config)
  service = new MemoryService(db, { ...config, dataDir: root, namespace: 'work',
    schedulerDisabled: true, backgroundTimersDisabled: true, hostMachineIdReader: () => 'private-composed-admin-host' })
  return { db, service, root }
}

test('validateContextPolicyInput enforces integers, ranges, ordering and known keys', () => {
  const current = { ...DEFAULT_CONTEXT_POLICY, families: {} }
  const ok = validateContextPolicyInput({ softPct: 55, leadSoftPct: 50, hardPct: 85, cooldownMinutes: 10, boundaryClearPct: 40, mode: 'automatic', hardWallRecovery: false }, current)
  assert.equal(ok.ok, true)
  if (ok.ok) assert.deepEqual(ok.policy, { mode: 'automatic', hardWallRecovery: false, softPct: 55, leadSoftPct: 50, hardPct: 85, cooldownMinutes: 10, boundaryClearPct: 40, waitingCompactPct: 80, families: {} })

  const bad = validateContextPolicyInput({ softPct: 60.5, hardPct: 101, cooldownMinutes: -1, mode: 'sometimes', hardWallRecovery: 'yes', bogus: 1 }, current)
  assert.equal(bad.ok, false)
  if (!bad.ok) {
    assert.match(bad.errors.softPct, /whole number/)
    assert.match(bad.errors.hardPct, /between 0 and 100/)
    assert.match(bad.errors.cooldownMinutes, /whole number/)
    assert.match(bad.errors.mode, /disabled, advisory, automatic/)
    assert.match(bad.errors.hardWallRecovery, /true or false/)
    assert.match(bad.errors.bogus, /unknown key/)
  }
  // The pre-mode flag is read for old rows but is no longer a writable key.
  const legacyWrite = validateContextPolicyInput({ enabled: false }, current)
  assert.equal(legacyWrite.ok, false)

  const ordering = validateContextPolicyInput({ softPct: 70, hardPct: 70 }, current)
  assert.equal(ordering.ok, false)
  if (!ordering.ok) assert.match(ordering.errors.hardPct, /greater than softPct/)

  const leadOrdering = validateContextPolicyInput({ leadSoftPct: 95 }, current)
  assert.equal(leadOrdering.ok, false)
  if (!leadOrdering.ok) assert.match(leadOrdering.errors.hardPct, /greater than leadSoftPct/)

  assert.equal(validateContextPolicyInput('nope', current).ok, false)
})

test('family overrides are sparse, validated per field, checked against the merged order, and removable', () => {
  const current = { ...DEFAULT_CONTEXT_POLICY, families: {} }
  const ok = validateContextPolicyInput({ families: { codex: { mode: 'automatic', softPct: 70 }, claude: { mode: 'disabled' } } }, current)
  assert.equal(ok.ok, true)
  if (!ok.ok) return
  assert.deepEqual(ok.policy.families, { codex: { mode: 'automatic', softPct: 70 }, claude: { mode: 'disabled' } })
  assert.equal(ok.policy.mode, 'advisory', 'a family override never changes the workspace default')

  const removed = validateContextPolicyInput({ families: { codex: null } }, ok.policy)
  assert.equal(removed.ok, true)
  if (removed.ok) assert.deepEqual(removed.policy.families, { claude: { mode: 'disabled' } })

  const bad = validateContextPolicyInput({ families: { codex: { softPct: 'x', bogus: 1 }, gemini: { mode: 'automatic' }, claude: 'off' } }, current)
  assert.equal(bad.ok, false)
  if (!bad.ok) {
    assert.match(bad.errors['families.codex.softPct'], /^families\.codex\.softPct must be a whole number/)
    assert.match(bad.errors['families.codex.bogus'], /unknown key/)
    assert.match(bad.errors['families.gemini'], /unknown family/)
    assert.match(bad.errors['families.claude'], /object of overrides, or null/)
  }

  // Each value is in range, but merged over the default (hardPct 90) the family would invert.
  const inverted = validateContextPolicyInput({ families: { antigravity: { softPct: 95 } } }, current)
  assert.equal(inverted.ok, false)
  if (!inverted.ok) assert.match(inverted.errors['families.antigravity.hardPct'], /greater than softPct \(95\)/)
})

test('Admin context-policy API reads defaults, persists edits, keeps legacy values and reports validation errors', async ctx => {
  const { service, db, root } = await setup(ctx)
  const wsId = 'ws-context-admin'
  await service.upsertWorkspaceAsync({ id: wsId, title: 'Context Admin', paths: [join(root, 'admin-workspace')] })
  // A workspace written before the enabled flag existed: only softPct overridden, no enabled key.
  const legacyId = 'ws-context-legacy'
  await service.upsertWorkspaceAsync({
    id: legacyId, title: 'Legacy', paths: [join(root, 'legacy-workspace')],
    metadata: { contextPolicy: { softPct: 72, hardPct: 91 } }
  })

  const port = await getFreePort()
  const runtime = await startWebServer({ host: '127.0.0.1', port, db, startIdleWakeTimer: false,
    tmuxRunner: () => ({ status: 0, stdout: '', stderr: '' }) })
  const base = `http://127.0.0.1:${port}`
  const headers = { 'Content-Type': 'application/json', Origin: base }
  try {
    const defaults = await (await fetch(`${base}/api/admin/workspaces/context-policy?workspaceId=${wsId}`)).json() as any
    assert.equal(defaults.ok, true)
    assert.equal(defaults.source, 'default')
    assert.deepEqual(defaults.policy, { ...DEFAULT_CONTEXT_POLICY, families: {} })
    assert.deepEqual(defaults.effective.codex, { ...DEFAULT_CONTEXT_POLICY })
    assert.deepEqual(defaults.commandCapabilities.claude, { compact: true, clear: true })
    assert.deepEqual(defaults.commandCapabilities.codex, { compact: true, clear: false }, 'Codex supports checkpoint-gated compact, not automatic fresh-chat clear')
    assert.equal(defaults.policy.softPct, 60)
    assert.equal(defaults.policy.leadSoftPct, 60)
    assert.equal(defaults.applyMode, 'next-idle-tick')

    const legacy = await (await fetch(`${base}/api/admin/workspaces/context-policy?workspaceId=${legacyId}`)).json() as any
    assert.equal(legacy.source, 'workspace')
    assert.deepEqual(legacy.configuredKeys.sort(), ['hardPct', 'softPct'])
    assert.equal(legacy.policy.softPct, 72, 'an explicit workspace value is preserved')
    assert.equal(legacy.policy.mode, 'advisory', 'legacy rows without a mode keep lifecycle handling on')

    const offId = 'ws-context-off'
    await service.upsertWorkspaceAsync({ id: offId, title: 'Off', paths: [join(root, 'off-workspace')], metadata: { contextPolicy: { enabled: false } } })
    const off = await (await fetch(`${base}/api/admin/workspaces/context-policy?workspaceId=${offId}`)).json() as any
    assert.equal(off.policy.mode, 'disabled', 'an operator who switched it off before modes existed stays off')

    const saved = await fetch(`${base}/api/admin/workspaces/context-policy`, {
      method: 'POST', headers,
      body: JSON.stringify({ workspaceId: wsId, policy: { softPct: 65, leadSoftPct: 55, cooldownMinutes: 15, mode: 'disabled', families: { codex: { mode: 'advisory', softPct: 70 } } } })
    })
    assert.equal(saved.status, 200)
    const savedBody = await saved.json() as any
    assert.equal(savedBody.source, 'workspace')
    assert.deepEqual(savedBody.policy, {
      mode: 'disabled', hardWallRecovery: true, softPct: 65, leadSoftPct: 55, hardPct: 90, cooldownMinutes: 15, boundaryClearPct: 45, waitingCompactPct: 80,
      families: { codex: { mode: 'advisory', softPct: 70 } }
    })
    assert.equal(savedBody.effective.claude.mode, 'disabled', 'claude inherits the disabled default')
    assert.equal(savedBody.effective.codex.mode, 'advisory', 'codex keeps its own mode')
    assert.equal(savedBody.effective.codex.softPct, 70)
    assert.equal(savedBody.effective.codex.leadSoftPct, 55, 'unset family keys inherit the workspace default')

    const reread = await service.getWorkspaceByIdAsync(wsId)
    assert.deepEqual(reread?.metadata?.contextPolicy, savedBody.policy, 'persisted as workspace.metadata.contextPolicy')
    assert.equal(reread?.status, 'active', 'saving the policy does not touch workspace status')

    const rejected = await fetch(`${base}/api/admin/workspaces/context-policy`, {
      method: 'POST', headers,
      body: JSON.stringify({ workspaceId: wsId, policy: { hardPct: 50, cooldownMinutes: 2.5 } })
    })
    assert.equal(rejected.status, 400)
    const rejectedBody = await rejected.json() as any
    assert.equal(rejectedBody.ok, false)
    assert.match(rejectedBody.errors.cooldownMinutes, /whole number/)
    const rejectedFamily = await fetch(`${base}/api/admin/workspaces/context-policy`, {
      method: 'POST', headers,
      body: JSON.stringify({ workspaceId: wsId, policy: { families: { opencode: { hardPct: 50 } } } })
    })
    assert.equal(rejectedFamily.status, 400)
    assert.match(((await rejectedFamily.json()) as any).errors['families.opencode.hardPct'], /greater than softPct/)
    const afterReject = (await service.getWorkspaceByIdAsync(wsId))?.metadata?.contextPolicy as { softPct?: number } | undefined
    assert.equal(afterReject?.softPct, 65, 'a rejected save changes nothing')

    // Clearing one family field in the panel sends that key as null (asserted in
    // admin-context-policy-panel.test.ts); only that field returns to inheritance.
    const withClaude = await fetch(`${base}/api/admin/workspaces/context-policy`, {
      method: 'POST', headers,
      body: JSON.stringify({ workspaceId: wsId, policy: { families: { claude: { softPct: 75, waitingCompactPct: 70 } } } })
    })
    assert.equal(withClaude.status, 200)
    const cleared = await fetch(`${base}/api/admin/workspaces/context-policy`, {
      method: 'POST', headers,
      body: JSON.stringify({ workspaceId: wsId, policy: { families: { claude: { mode: null, softPct: 75, waitingCompactPct: null } } } })
    })
    assert.equal(cleared.status, 200)
    const clearedBody = await cleared.json() as any
    assert.deepEqual(clearedBody.policy.families, { codex: { mode: 'advisory', softPct: 70 }, claude: { softPct: 75 } })
    assert.equal(clearedBody.effective.claude.waitingCompactPct, 50, 'the cleared family field inherits the Claude product preset')
    assert.deepEqual(clearedBody.familyPresets, { claude: { softPct: 50, leadSoftPct: 50, waitingCompactPct: 50, boundaryClearPct: 50 } })
    assert.equal(clearedBody.effective.claude.softPct, 75)
    assert.deepEqual((await service.getWorkspaceByIdAsync(wsId))?.metadata?.contextPolicy, clearedBody.policy)

    const missing = await fetch(`${base}/api/admin/workspaces/context-policy?workspaceId=nope`)
    assert.equal(missing.status, 404)
    const noId = await fetch(`${base}/api/admin/workspaces/context-policy`)
    assert.equal(noId.status, 400)
  } finally {
    await runtime.close()
  }
})

test('waitingCompactPct defaults to 80, validates like the other thresholds and round-trips per family', () => {
  const current = { ...DEFAULT_CONTEXT_POLICY, families: {} }
  assert.equal(DEFAULT_CONTEXT_POLICY.waitingCompactPct, 80)
  assert.equal(resolveContextPolicy(undefined).waitingCompactPct, 80, 'no stored policy reads the default')
  assert.equal(resolveContextPolicy({ contextPolicy: { softPct: 60 } }).waitingCompactPct, 80, 'a row written before the key existed still reads')
  assert.equal(resolveContextPolicy({ contextPolicy: { waitingCompactPct: 'high' } }).waitingCompactPct, 80, 'an invalid stored value falls back')

  const set = validateContextPolicyInput({ waitingCompactPct: 85, families: { codex: { waitingCompactPct: 70 } } }, current)
  assert.equal(set.ok, true)
  if (!set.ok) return
  assert.equal(set.policy.waitingCompactPct, 85)
  const stored = resolveContextPolicy({ contextPolicy: set.policy })
  assert.equal(resolveFamilyContextPolicy(stored, 'antigravity').waitingCompactPct, 85, 'families without a preset inherit the workspace value')
  assert.equal(resolveFamilyContextPolicy(stored, 'claude').waitingCompactPct, 50, 'Claude inherits its product preset over the workspace value')
  assert.equal(resolveFamilyContextPolicy(stored, 'codex').waitingCompactPct, 70, 'a family override is effective for that family')

  for (const bad of [101, -1, 80.5, '80']) {
    const result = validateContextPolicyInput({ waitingCompactPct: bad }, current)
    assert.equal(result.ok, false)
    if (!result.ok) assert.match(result.errors.waitingCompactPct ?? '', /whole number between 0 and 100/)
  }
  const familyBad = validateContextPolicyInput({ families: { claude: { waitingCompactPct: 120 } } }, current)
  assert.equal(familyBad.ok, false)
  if (!familyBad.ok) assert.ok(familyBad.errors['families.claude.waitingCompactPct'])

  // A null family key unsets only that field; omitted keys keep their override (partial semantics).
  const stored80 = { ...DEFAULT_CONTEXT_POLICY, families: { claude: { softPct: 75, waitingCompactPct: 70 }, codex: { waitingCompactPct: 70 } } }
  const unset = validateContextPolicyInput({ families: { claude: { waitingCompactPct: null } } }, stored80)
  assert.equal(unset.ok, true)
  if (unset.ok) {
    assert.deepEqual(unset.policy.families, { claude: { softPct: 75 }, codex: { waitingCompactPct: 70 } })
    assert.equal(resolveFamilyContextPolicy(unset.policy, 'claude').waitingCompactPct, 50, 'an unset Claude field returns to its product preset')
  }
  const emptied = validateContextPolicyInput({ families: { codex: { waitingCompactPct: null } } }, stored80)
  assert.equal(emptied.ok, true)
  if (emptied.ok) assert.equal(emptied.policy.families.codex, undefined, 'unsetting the last field removes the override')
  const workspaceNull = validateContextPolicyInput({ waitingCompactPct: null }, stored80)
  assert.equal(workspaceNull.ok, false, 'the workspace default cannot be unset')
  const unknownNull = validateContextPolicyInput({ families: { claude: { bogus: null } } }, stored80)
  assert.equal(unknownNull.ok, false, 'a null unknown key is still rejected')
})


test('Admin bulk context mode requires local authority, preserves all-status raw settings and isolates namespaces', async ctx => {
  const { service, db, root } = await setup(ctx)
  const sql = db.getAdapter().requireSqlite()
  const statuses = ['active', 'idle', 'paused', 'draining', 'archived'] as const
  const originals = new Map<string, { raw: string | null; status: string; primaryPath: string }>()
  for (const [index, status] of statuses.entries()) {
    const id = 'bulk-' + index
    const primaryPath = join(root, id)
    await service.upsertWorkspaceAsync({ id, title: id, paths: [primaryPath], metadata: { keep: { list: [1, null] }, contextPolicy: { mode: 'disabled', softPct: 61, hardWallRecovery: false, future: 12, families: { codex: { mode: 'advisory', softPct: 72 }, claude: { waitingCompactPct: 76 }, other: { mode: 'future' } } } } })
    sql.prepare('UPDATE workspaces SET status = ? WHERE id = ?').run(status, id)
    if (index === 0) sql.prepare('UPDATE workspaces SET metadata_json = NULL WHERE id = ?').run(id)
    const raw = (sql.prepare('SELECT metadata_json AS raw FROM workspaces WHERE id = ?').get(id) as { raw: string | null }).raw
    originals.set(id, { raw, status, primaryPath })
  }
  await service.upsertWorkspaceAsync({ id: 'foreign', title: 'Foreign', namespace: 'other', paths: [join(root, 'foreign')], metadata: { contextPolicy: { mode: 'disabled' } } })
  const port = await getFreePort()
  const runtime = await startWebServer({ host: '127.0.0.1', port, db, startIdleWakeTimer: false, tmuxRunner: () => ({ status: 0, stdout: '', stderr: '' }) })
  const base = 'http://127.0.0.1:' + port
  const endpoint = base + '/api/admin/workspaces/context-policy/bulk?namespace=work'
  const headers = { 'Content-Type': 'application/json', Origin: base, 'x-operator-authority': 'true' }
  const summary = async () => (await (await fetch(endpoint)).json()) as { revision: string; count: number; inactiveCount: number; mixed: boolean }
  try {
    const before = await summary()
    assert.equal(before.count, 5)
    assert.equal(before.inactiveCount, 4)
    assert.equal(before.mixed, true)
    const post = (body: unknown, requestHeaders: Record<string, string> = headers) => fetch(endpoint, { method: 'POST', headers: requestHeaders, body: JSON.stringify(body) })
    assert.equal((await post({ mode: 'automatic', expectedRevision: before.revision }, { 'Content-Type': 'application/json', Origin: base })).status, 403)
    assert.equal((await post({ mode: 'automatic', expectedRevision: before.revision, actorAgentId: 'operator' })).status, 400)
    assert.equal((await post({ mode: 'automatic', expectedRevision: before.revision }, { ...headers, Origin: 'https://untrusted.example' })).status, 403)
    const foreignRevision = ((await (await fetch(base + '/api/admin/workspaces/context-policy/bulk?namespace=other')).json()) as { revision: string }).revision
    assert.equal((await post({ mode: 'automatic', expectedRevision: foreignRevision })).status, 409)
    const response = await post({ mode: 'automatic', expectedRevision: before.revision })
    assert.equal(response.status, 200)
    const result = await response.json() as { outcome: string; results: Array<{ writeState: string }> }
    assert.equal(result.outcome, 'complete')
    assert.ok(result.results.every(row => row.writeState === 'committed'))
    for (const [id, original] of originals) {
      const row = sql.prepare('SELECT metadata_json AS raw, status, primary_path AS path FROM workspaces WHERE id = ?').get(id) as { raw: string; status: string; path: string }
      const expected = original.raw === null ? { contextPolicy: { mode: 'automatic' } } : JSON.parse(original.raw)
      if (original.raw !== null) { expected.contextPolicy.mode = 'automatic'; expected.contextPolicy.families.codex.mode = 'automatic' }
      assert.deepEqual(JSON.parse(row.raw), expected)
      assert.equal(row.status, original.status)
      assert.equal(row.path, original.primaryPath)
    }
    assert.equal((await service.getWorkspaceByIdAsync('foreign'))?.metadata?.contextPolicy && JSON.parse((sql.prepare('SELECT metadata_json AS raw FROM workspaces WHERE id = ?').get('foreign') as { raw: string }).raw).contextPolicy.mode, 'disabled')
    assert.equal((await post({ mode: 'disabled', expectedRevision: before.revision })).status, 409)
    sql.prepare('UPDATE workspaces SET metadata_json = ? WHERE id = ?').run('null', 'bulk-1')
    const invalidRevision = (await summary()).revision
    const invalid = await (await post({ mode: 'disabled', expectedRevision: invalidRevision })).json() as { outcome: string; results: Array<{ writeState: string }> }
    assert.equal(invalid.outcome, 'preflight_failed')
    assert.ok(invalid.results.every(row => row.writeState === 'not_written'))
    assert.equal(JSON.parse((sql.prepare('SELECT metadata_json AS raw FROM workspaces WHERE id = ?').get('bulk-0') as { raw: string }).raw).contextPolicy.mode, 'automatic')
  } finally { await runtime.close() }
})
