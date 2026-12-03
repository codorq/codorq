import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/core/service.js'
import { CORE_CREDENTIAL_SCHEMA } from '../src/core/credentials/postgres-store.js'
import { readLegacyIdentityPolicy, withLegacyIdentityPolicy } from '../src/core/credentials/legacy-context.js'
import { createPrivateDirectory, writePrivateCredential } from '../src/core/credentials/private-files.js'
import { consumeIdentityProof, hashIdentityProofToken } from '../src/core/identity-proofs.js'
import { bindMcpTransportSessionAsync, type SessionsDeps } from '../src/core/sessions.js'
import { fakeDatabase, installation } from './support/legacy-coexistence-fixture.js'
import { buildTestMemoryConfig, createTestMemoryDb } from './support/memory-db.js'
import { namespacedPaneId } from './support/pane-ids.js'

// Identity write helpers under explicit legacy coexistence: inside a request policy context the
// proof consume and the transport binding run in the mode fence, so a cutover that committed
// first refuses them; outside one they run unchanged. Fake fence SQL, static seam guards, and
// real-PostgreSQL cases (named postgres:) for registration, session start and unregister.

function underPolicy() {
  const { dataDir } = installation()
  const db = fakeDatabase()
  const policy = readLegacyIdentityPolicy(dataDir)
  assert.ok(policy)
  return { db, run: <T>(operation: () => Promise<T>) => withLegacyIdentityPolicy(policy, operation) }
}

const proofInput = { token: 'proof-token', workspaceId: 'workspace-a', agentId: 'legacy-a' }

test('proof consume runs inside the fence for a legacy actor', async () => {
  const { db, run } = underPolicy()
  db.state.proofs.set(hashIdentityProofToken('proof-token'), 'legacy-a')
  await run(() => consumeIdentityProof(db.adapter, proofInput))
  assert.deepEqual(db.state.writes, ['UPDATE identity_proofs SET consumed_at'])
  assert.deepEqual(db.state.actorsChecked, [['legacy-a']], 'one fence transaction named the actor and committed the write')
})

test('proof consume refuses, writing nothing, when the claimed or stored agent was cut over', async () => {
  const claimed = underPolicy()
  claimed.db.state.modes.set('legacy-a', 'core-credential')
  claimed.db.state.proofs.set(hashIdentityProofToken('proof-token'), 'legacy-a')
  await assert.rejects(claimed.run(() => consumeIdentityProof(claimed.db.adapter, proofInput)), /core_credential_required/)
  assert.deepEqual(claimed.db.state.writes, [])

  const stored = underPolicy()
  stored.db.state.modes.set('core-b', 'core-credential')
  stored.db.state.proofs.set(hashIdentityProofToken('proof-token'), 'core-b')
  await assert.rejects(stored.run(() => consumeIdentityProof(stored.db.adapter, proofInput)), /core_credential_required/)
  assert.deepEqual(stored.db.state.writes, [])
})

const sessionsDeps = (adapter: unknown) => ({ adapter } as unknown as SessionsDeps)

test('transport binding is fenced by the session and previous transport actors', async () => {
  const legacy = underPolicy()
  legacy.db.state.binding = ['legacy-a']
  await legacy.run(() => bindMcpTransportSessionAsync(sessionsDeps(legacy.db.adapter), { transportSessionId: 'transport-1', runtimeSessionId: 'runtime-1' }))
  assert.equal(legacy.db.state.writes.length, 2)

  const cutOver = underPolicy()
  cutOver.db.state.binding = ['core-b']
  cutOver.db.state.modes.set('core-b', 'core-credential')
  await assert.rejects(cutOver.run(() => bindMcpTransportSessionAsync(sessionsDeps(cutOver.db.adapter), { transportSessionId: 'transport-1', runtimeSessionId: 'runtime-1' })), /core_credential_required/)
  assert.deepEqual(cutOver.db.state.writes, [])

  // A binding that names no actor at all is refused rather than written unfenced.
  const orphan = underPolicy()
  await assert.rejects(orphan.run(() => bindMcpTransportSessionAsync(sessionsDeps(orphan.db.adapter), { transportSessionId: 'transport-1', runtimeSessionId: 'runtime-1' })), /core_credential_required/)
  assert.deepEqual(orphan.db.state.writes, [])
})

test('outside a coexistence request the helpers keep their unchanged unfenced path', async () => {
  const db = fakeDatabase()
  // The fake pool refuses raw queries, which proves no fence transaction was opened and the
  // helper went straight to the ordinary pool.
  await assert.rejects(consumeIdentityProof(db.adapter, proofInput), /raw pool query outside the fence/)
  await assert.rejects(bindMcpTransportSessionAsync(sessionsDeps(db.adapter), { transportSessionId: 't', runtimeSessionId: 'r' }), /raw pool query outside the fence/)
  assert.equal(db.state.fences, 0)
})

// Registration and session start interleave native pane/process work with their row writes, and
// their PostgreSQL paths need a real database. These guards pin the seam: the identity row
// writes sit inside the fence callback and no native step does.
function fencedRegion(source: string, fnStart: string, fenceStart: string, fenceEnd: string) {
  const fn = source.indexOf(fnStart)
  assert.ok(fn >= 0, fnStart)
  const start = source.indexOf(fenceStart, fn)
  const end = source.indexOf(fenceEnd, start)
  assert.ok(start > fn && end > start, `${fnStart}: fence region found`)
  return { before: source.slice(fn, start), inside: source.slice(start, end), after: source.slice(end, end + 600) }
}

test('static: session start fences its session, agent and binding row writes after all native evidence', async () => {
  const { readFileSync } = await import('node:fs')
  const source = readFileSync(new URL('../src/core/sessions.ts', import.meta.url), 'utf8')
  const region = fencedRegion(source, 'export async function startRuntimeSessionAsync', 'await withLegacyIdentityWrite(deps.adapter', '\n  })\n\n  const out = await getRuntimeSessionByIdAsync')
  for (const write of ['INSERT INTO sessions', 'UPDATE agent_instances', 'UPDATE terminal_bindings']) assert.ok(region.inside.includes(write), write)
  assert.match(region.inside, /legacyBindingActors\(tx, \{ runtimeSessionIds: \[sessionId\] \}\)/)
  for (const native of ['runtimeProcessPaneAsync(', 'validatePaneProcess(', 'isSamePaneReclaimAsync(', 'assertPaneOwner(']) {
    assert.ok(region.before.includes(native), `${native} runs before the fence`)
    assert.ok(!region.inside.includes(native), `${native} never runs inside the fence`)
  }
})

test('static: registration fences its agent and session row writes and relabels panes after the fence', async () => {
  const { readFileSync } = await import('node:fs')
  const source = readFileSync(new URL('../src/core/service.ts', import.meta.url), 'utf8')
  const region = fencedRegion(source, 'private async registerAgentInstancePostgresLocked(', 'nextId = await withLegacyIdentityWrite(this.getAdapter()', '\n    })\n    if (relabelReclaimed) {')
  for (const write of ['UPDATE agent_instances', 'INSERT INTO agent_instances', 'INSERT INTO sessions']) assert.ok(region.inside.includes(write), write)
  assert.match(region.inside, /reclaimedId \? \[reclaimedId\] : \[\]/)
  assert.match(region.inside, /legacyBindingActors\(tx, \{ runtimeSessionIds: \[targetSessionId\] \}\)/)
  assert.ok(!region.inside.includes('relabelTerminalBindingPaneTitlesAsync'), 'native relabel never runs inside the fence')
  assert.ok(region.after.includes('relabelTerminalBindingPaneTitlesAsync'), 'relabel runs right after the fence')
})

test('static: registration follow-on writes and the unregister status write run in the fence', async () => {
  const { readFileSync } = await import('node:fs')
  const source = readFileSync(new URL('../src/core/service.ts', import.meta.url), 'utf8')
  const followOn = fencedRegion(source, 'private async registerAgentInstancePostgresLocked(', 'await withLegacyIdentityWrite(this.getAdapter(), async () => [...new Set([nextId', '\n    })\n\n    await this.supersedeDuplicateSessionInstancesAsync')
  for (const write of ['restoreRecoveredAssignmentsToReclaimedAgentPostgres(', 'UPDATE workspaces', 'INSERT INTO lead_transitions']) assert.ok(followOn.inside.includes(write), write)
  assert.ok(followOn.before.includes('await this.expireStaleAgentsPostgres('), 'the liveness reaper stays outside the fence')

  const unregister = fencedRegion(source, '  async unregisterAgentInstanceAsync(', 'const result = await withLegacyIdentityWrite(this.getAdapter(), async () => [agentId', '\n    ))\n    const changes = result.rowCount')
  assert.match(unregister.inside, /UPDATE agent_instances\s+SET status = 'expired'/)
  assert.ok(!unregister.inside.includes('releaseAgentTerminalBindingsPostgres'), 'pane repaint stays outside the fence')
  assert.ok(unregister.after.includes('releaseAgentTerminalBindingsPostgres'))
})

// Hosted-CI regression for the legacy coexistence mode fence on the real PostgreSQL write paths
// of registration and session start (task 94812358, finding a40454ce). Runs only where the test
// PostgreSQL service exists (the local guarded runner skips /postgres/i). Each run owns its own
// random schema; the core credential tables are created inside it. No credential is issued.

const INSTALLATION = 'installation-fence-pg'

async function fencedPostgres(panes: string[] = []) {
  const config = buildTestMemoryConfig({ dbEngine: 'postgres' })
  const db = await createTestMemoryDb(config)
  // Pane provenance through the supported injection seams: each listed pane is a synthetic shell
  // whose only child is a codex provider running as a live process of this test (this process or
  // its parent), so process provenance passes deterministically and the mode fence decides.
  const providers = [process.pid, process.ppid]
  assert.ok(panes.length <= providers.length)
  const paneRoot = (index: number) => 72110 + index
  const service = new MemoryService(db, {
    ...config,
    tmuxRunner: (args) => ({
      status: 0, stderr: '', stdout: args[0] === 'list-panes'
        ? panes.map((pane, index) => `${pane}\ttns-fence-pg\t0\t${index}\t\t/tmp\tcodex\t${paneRoot(index)}\t0`).join('\n') : ''
    }),
    processLister: (rootPid?: number) => panes.flatMap((_, index) => [
      { pid: paneRoot(index), ppid: 1, command: 'zsh' },
      { pid: providers[index], ppid: paneRoot(index), command: 'codex' }
    ]).filter(row => rootPid === undefined || row.pid === rootPid || row.ppid === rootPid),
    processStartTimeReader: () => '2026-11-07T00:00:00.000Z'
  })
  const pool = db.getAdapter().requirePostgres()
  await pool.query(CORE_CREDENTIAL_SCHEMA)
  await pool.query('INSERT INTO core_auth_installations (id, format, minimum_reader, restore_generation) VALUES ($1, 1, 1, 1)', [INSTALLATION])
  const root = mkdtempSync(join(tmpdir(), 'fence-pg-'))
  const dataDir = join(root, 'data')
  const fenceDir = join(root, 'host')
  createPrivateDirectory(dataDir)
  createPrivateDirectory(fenceDir)
  createPrivateDirectory(join(dataDir, 'core-auth'))
  const hostFenceFile = join(fenceDir, 'generation.json')
  writePrivateCredential(hostFenceFile, { format: 1, installationId: INSTALLATION, status: 'active', generation: 1 })
  writePrivateCredential(join(dataDir, 'core-auth', 'reader.json'), { format: 1, minimumReader: 1, requireCredentials: false, installationId: INSTALLATION, hostFenceFile })
  const policy = readLegacyIdentityPolicy(dataDir)
  assert.ok(policy)
  const cutOver = (agentId: string) => pool.query('INSERT INTO core_auth_actors (installation_id, agent_id, record) VALUES ($1, $2, $3)', [
    INSTALLATION, agentId, JSON.stringify({ installationId: INSTALLATION, agentId, mode: 'core-credential' })
  ])
  const agentRow = async (agentId: string) => (await pool.query('SELECT status, updated_at, session_id, metadata_json FROM agent_instances WHERE id = $1', [agentId])).rows[0]
  const sessionRows = async (agentId: string) => (await pool.query('SELECT id, agent_id, status, updated_at FROM sessions WHERE agent_id = $1 ORDER BY id', [agentId])).rows
  return { db, service, pool, policy, cutOver, agentRow, sessionRows, legacy: <T>(operation: () => Promise<T>) => withLegacyIdentityPolicy(policy, operation) }
}

test('postgres: a coexistence registration that reclaims a cut-over agent is refused before its writes', { timeout: 60000 }, async () => {
  const f = await fencedPostgres()
  try {
    const workspaceId = 'fence-pg'
    await f.service.upsertWorkspaceAsync({ id: workspaceId, title: 'Fence PG', paths: ['/tmp/fence-pg'] })
    const prior = await f.service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev'], sessionId: 'session-prior' })
    await f.service.unregisterAgentInstanceAsync(prior.id, 'exit')
    const before = await f.agentRow(prior.id)
    const beforeSessions = await f.sessionRows(prior.id)
    await f.cutOver(prior.id)
    for (const key of ['warmStartFrom', 'warmRestartFrom', 'previousId']) {
      await assert.rejects(f.legacy(() => f.service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev'], sessionId: `session-${key}`, metadata: { [key]: prior.id } })), /core_credential_required/, key)
    }
    assert.deepEqual(await f.agentRow(prior.id), before, 'the cut-over agent row is unchanged')
    assert.deepEqual(await f.sessionRows(prior.id), beforeSessions, 'its session rows are unchanged')

    // Positive control: a still-legacy agent is reclaimed normally under the same policy.
    const legacy = await f.service.registerAgentInstance({ workspaceId, family: 'codex', roles: ['dev'], sessionId: 'session-legacy' })
    await f.service.unregisterAgentInstanceAsync(legacy.id, 'exit')
    const reclaimed = await f.legacy(() => f.service.registerAgentInstance({ workspaceId, family: 'codex', roles: ['dev'], sessionId: 'session-legacy-2', metadata: { warmStartFrom: legacy.id } }))
    assert.equal(reclaimed.id, legacy.id)
  } finally { await f.db.close() }
})

test('postgres: a coexistence session start and unregister for a cut-over agent are refused, legacy ones proceed', { timeout: 60000 }, async () => {
  const f = await fencedPostgres()
  try {
    const workspaceId = 'fence-pg-start'
    await f.service.upsertWorkspaceAsync({ id: workspaceId, title: 'Fence PG start', paths: ['/tmp/fence-pg-start'] })
    const core = await f.service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev'], sessionId: 'session-core' })
    const legacy = await f.service.registerAgentInstance({ workspaceId, family: 'codex', roles: ['dev'], sessionId: 'session-legacy' })
    await f.cutOver(core.id)
    const before = await f.agentRow(core.id)
    await assert.rejects(f.legacy(() => f.service.startRuntimeSessionAsync({ workspaceId, agentId: core.id, sessionId: 'session-core-2' })), /core_credential_required/)
    assert.deepEqual(await f.agentRow(core.id), before)
    await assert.rejects(f.legacy(() => f.service.unregisterAgentInstanceAsync(core.id, 'exit')), /core_credential_required/)
    assert.deepEqual(await f.agentRow(core.id), before, 'a refused unregister leaves the cut-over agent active')
    const started = await f.legacy(() => f.service.startRuntimeSessionAsync({ workspaceId, agentId: legacy.id, sessionId: 'session-legacy' }))
    assert.equal(started.agentId, legacy.id)
    assert.equal(await f.legacy(() => f.service.unregisterAgentInstanceAsync(legacy.id, 'exit')), true)
    assert.equal((await f.agentRow(legacy.id))?.status, 'expired')
  } finally { await f.db.close() }
})

test('postgres: a registration racing a cutover waits for it and is then refused', { timeout: 60000 }, async () => {
  const f = await fencedPostgres()
  const cutover = await f.pool.connect()
  try {
    const workspaceId = 'fence-pg-race'
    await f.service.upsertWorkspaceAsync({ id: workspaceId, title: 'Fence PG race', paths: ['/tmp/fence-pg-race'] })
    const prior = await f.service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev'], sessionId: 'session-race' })
    await f.service.unregisterAgentInstanceAsync(prior.id, 'exit')
    // The operator cutover holds the installation row exclusively while it changes the mode.
    await cutover.query('BEGIN')
    await cutover.query('SELECT id FROM core_auth_installations WHERE id = $1 FOR UPDATE', [INSTALLATION])
    let settled = false
    const racing = f.legacy(() => f.service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev'], sessionId: 'session-race-2', metadata: { warmStartFrom: prior.id } }))
      .finally(() => { settled = true })
    racing.catch(() => undefined)
    // Prove the legacy fence is actually blocked on the cutover's row lock (a row-lock wait is a
    // transactionid Lock wait), well inside the fence's 1s statement timeout.
    let blocked = false
    for (let waited = 0; waited < 700 && !blocked; waited += 25) {
      const waiting = await f.pool.query(`SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE wait_event_type = 'Lock' AND state = 'active' AND query LIKE '%FROM core_auth_installations%FOR SHARE%'`)
      blocked = waiting.rows[0].n > 0
      if (!blocked) await new Promise(resolve => setTimeout(resolve, 25))
    }
    assert.equal(blocked, true, 'the legacy registration fence waits on the cutover lock')
    assert.equal(settled, false, 'the legacy write waits for the cutover instead of passing a stale check')
    await cutover.query('INSERT INTO core_auth_actors (installation_id, agent_id, record) VALUES ($1, $2, $3)', [
      INSTALLATION, prior.id, JSON.stringify({ installationId: INSTALLATION, agentId: prior.id, mode: 'core-credential' })
    ])
    await cutover.query('COMMIT')
    await assert.rejects(racing, /core_credential_required/)
    assert.equal((await f.agentRow(prior.id))?.status, 'expired', 'the reclaim never landed')
  } finally {
    cutover.release()
    await f.db.close()
  }
})

test('postgres: a coexistence registration that reclaims a cut-over agent by pane coordinates is refused; a legacy pane reclaim proceeds', { timeout: 60000 }, async () => {
  const corePane = namespacedPaneId(1694)
  const legacyPane = namespacedPaneId(1695)
  const f = await fencedPostgres([corePane, legacyPane])
  try {
    const workspaceId = 'fence-pg-pane'
    await f.service.upsertWorkspaceAsync({ id: workspaceId, title: 'Fence PG pane', paths: ['/tmp/fence-pg-pane'] })
    const core = await f.service.registerAgentInstance({ workspaceId, family: 'codex', roles: ['dev'], sessionId: 'pane-core' })
    await f.service.startRuntimeSessionAsync({ workspaceId, agentId: core.id, sessionId: 'pane-core', primaryPaneId: corePane, pid: 2147483647 })
    const legacy = await f.service.registerAgentInstance({ workspaceId, family: 'codex', roles: ['dev'], sessionId: 'pane-legacy' })
    await f.service.startRuntimeSessionAsync({ workspaceId, agentId: legacy.id, sessionId: 'pane-legacy', primaryPaneId: legacyPane, pid: 2147483647 })
    await f.cutOver(core.id)
    const before = await f.agentRow(core.id)
    const beforeSessions = await f.sessionRows(core.id)
    await assert.rejects(f.legacy(() => f.service.registerAgentInstance({ workspaceId, family: 'codex', roles: ['dev'], sessionId: 'pane-core-thread', primaryPaneId: corePane })), /core_credential_required/)
    assert.deepEqual(await f.agentRow(core.id), before)
    assert.deepEqual(await f.sessionRows(core.id), beforeSessions)
    const recovered = await f.legacy(() => f.service.registerAgentInstance({ workspaceId, family: 'codex', roles: ['dev'], sessionId: 'pane-legacy-thread', primaryPaneId: legacyPane }))
    assert.equal(recovered.id, legacy.id, 'the same pane reclaim of a legacy agent is unaffected')
  } finally { await f.db.close() }
})
