process.env.NODE_ENV = 'test'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { MemoryService } from '../src/core/service.js'
import { BOUND_SESSION_PROCESS_DEAD_EXIT_REASON } from '../src/core/agent-liveness.js'
import { callsignSlotSuffix } from '../src/core/callsign.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { createIdentityPostgresFixture } from './support/identity-postgres-fixture.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'

const semanticDisabled: SemanticRuntimeConfig = {
  enabled: false,
  provider: 'local-hash',
  model: 'local-hash-v1',
  dims: 384,
  minScore: 0.22,
  maxCandidates: 400,
  scoreWeight: 2,
  commandTimeoutMs: 8000
}

// Above the OS PID ceiling, so process.kill(DEAD_PID, 0) always reports ESRCH.
const DEAD_PID = 2_147_483_646
const PANE_REVIEWER = '%900011'
const PANE_DEV = '%900012'
const PANE_OTHER = '%900013'
const LOCAL_MACHINE = 'machine-synthetic-reservation-01'
const POSTGRES_PROBE = { host: 'localhost', port: 5432, database: 'codorq-test', ssl: false }

const postgresFixture = createIdentityPostgresFixture()

async function postgresAvailable(t: TestContext): Promise<boolean> {
  const probe = new pg.Pool({ ...POSTGRES_PROBE, connectionTimeoutMillis: 2000 })
  try {
    await probe.query('SELECT 1')
    return true
  } catch (error) {
    const errors = error instanceof AggregateError ? error.errors : [error]
    if (errors.length > 0 && errors.every((entry: any) => ['ECONNREFUSED', 'ENOTFOUND', '3D000'].includes(entry?.code))) {
      t.skip('Postgres unavailable for integration check: localhost:5432 / codorq-test unreachable')
      return false
    }
    throw error
  } finally {
    await probe.end()
  }
}

async function runSql(service: MemoryService, sql: string, params: unknown[]): Promise<void> {
  const adapter = service.getAdapter()
  if (adapter.engine === 'sqlite') {
    adapter.requireSqlite().prepare(sql).run(...params)
    return
  }
  let idx = 0
  await adapter.requirePostgres().query(sql.replace(/\?/g, () => `$${++idx}`), params)
}

async function withIsolatedFixture(
  engine: 'sqlite' | 'postgres',
  t: TestContext,
  fn: (ctx: {
    service: MemoryService
    wsId: string
    provider: ReturnType<typeof providerProcessFixture>
    setPaneTitle: (paneId: string, title: string) => void
    reapDeadBoundProcess: (agentId: string, sessionId: string) => Promise<void>
  }) => Promise<void>
) {
  const execute = async (migratedDb?: Awaited<ReturnType<typeof createTestMemoryDb>>) => {
    const db = migratedDb ?? await createTestMemoryDb({ dbEngine: engine })
    const dataDir = mkdtempSync(join(tmpdir(), 'codorq-callsign-reap-'))
    const provider = providerProcessFixture([
      { id: PANE_REVIEWER, session: 'tns-synth', family: 'codex', index: 1, providerPid: process.pid },
      { id: PANE_DEV, session: 'tns-synth', family: 'codex', index: 2, providerPid: process.pid },
      { id: PANE_OTHER, session: 'tns-synth', family: 'claude', index: 3, providerPid: process.pid }
    ])
    const paneTitles = new Map<string, string>()
    const setPaneTitle = (paneId: string, title: string) => {
      paneTitles.set(paneId, title)
    }
    const service = new MemoryService(db, {
      dataDir,
      redactSensitive: false,
      namespace: 'work',
      policy: 'default',
      sensitivity: 'private',
      semantic: semanticDisabled,
      tmuxRunner: (args) => {
        const res = provider.evidence(args) ?? { status: 0, stdout: '', stderr: '' }
        if (args[0] === 'list-panes' && res.stdout && paneTitles.size > 0) {
          res.stdout = res.stdout
            .split('\n')
            .map((line) => {
              if (!line) return line
              const cols = line.split('\t')
              if (cols.length >= 5 && paneTitles.has(cols[0])) {
                cols[4] = paneTitles.get(cols[0])!
              }
              return cols.join('\t')
            })
            .join('\n')
        }
        return res
      },
      processLister: provider.processLister,
      processStartTimeReader: provider.processStartTimeReader,
      hostMachineIdReader: () => LOCAL_MACHINE
    })
    const wsId = `ws-synth-${engine}`
    try {
      await service.upsertWorkspaceAsync({ id: wsId, title: 'Synthetic Callsign WS', paths: [`/tmp/${wsId}`] })
      const reapDeadBoundProcess = async (agentId: string, sessionId: string) => {
        await runSql(service, 'UPDATE sessions SET pid = ? WHERE id = ?', [DEAD_PID, sessionId])
        await service.expireStaleAgents(wsId)
        const reaped = await service.getAgentInstanceByIdAsync(agentId)
        assert.equal(reaped?.status, 'expired')
        assert.equal(reaped?.exitReason, BOUND_SESSION_PROCESS_DEAD_EXIT_REASON)
      }
      await fn({ service, wsId, provider, setPaneTitle, reapDeadBoundProcess })
    } finally {
      if (migratedDb) await service.close()
      else await db.close()
      rmSync(dataDir, { recursive: true, force: true })
    }
  }

  if (engine === 'sqlite') {
    await execute()
    return
  }

  // Probe reachability before entering postgresFixture so migration, reset, teardown,
  // and test assertions never get swallowed as skips.
  if (!await postgresAvailable(t)) return
  await postgresFixture((db) => execute(db))
}

for (const engine of ['sqlite', 'postgres'] as const) {
  test(`${engine}: separate-pane registration does not reuse callsign of a pane-recoverable process-dead identity, and pane recovery restores owner`, async (t) => {
    await withIsolatedFixture(engine, t, async ({ service, wsId, reapDeadBoundProcess }) => {
      const reviewerSession = `sess-rev-${engine}`
      const reviewer = await service.registerAgentInstance({
        workspaceId: wsId,
        family: 'codex',
        roles: ['reviewer'],
        sessionId: reviewerSession,
        primaryPaneId: PANE_REVIEWER
      })
      await service.startRuntimeSessionAsync({
        workspaceId: wsId,
        agentId: reviewer.id,
        sessionId: reviewerSession,
        primaryPaneId: PANE_REVIEWER,
        tmuxSessionName: 'tns-synth'
      })
      assert.ok(reviewer.operatorLabel?.endsWith('-alpha'), `expected reviewer to claim alpha slot, got ${reviewer.operatorLabel}`)

      // Expire reviewer A's recorded provider process using the real reaper.
      await reapDeadBoundProcess(reviewer.id, reviewerSession)

      // Process-expired agent remains non-dispatchable until legitimate recovery.
      const activeAfterReap = await service.listActiveAgentInstancesAsync(wsId)
      assert.equal(activeAfterReap.some((agent) => agent.id === reviewer.id), false)
      const bindingAfterReap = await service.getTerminalBinding(reviewer.id, wsId)
      assert.equal(bindingAfterReap?.status, 'transport_dead')
      assert.equal(bindingAfterReap?.tmuxPaneId, PANE_REVIEWER)

      // Register dev B in a separate pane -> must receive a distinct callsign and leave A's reaped row intact.
      const devSession = `sess-dev-${engine}`
      const dev = await service.registerAgentInstance({
        workspaceId: wsId,
        family: 'codex',
        roles: ['dev'],
        sessionId: devSession,
        primaryPaneId: PANE_DEV
      })
      await service.startRuntimeSessionAsync({
        workspaceId: wsId,
        agentId: dev.id,
        sessionId: devSession,
        primaryPaneId: PANE_DEV,
        tmuxSessionName: 'tns-synth'
      })

      assert.notEqual(dev.id, reviewer.id)
      assert.notEqual(dev.operatorLabel, reviewer.operatorLabel)
      assert.notEqual(callsignSlotSuffix(dev.operatorLabel || ''), callsignSlotSuffix(reviewer.operatorLabel || ''))

      // Cross-family registration also avoids the reserved suffix.
      const qaSession = `sess-qa-${engine}`
      const qa = await service.registerAgentInstance({
        workspaceId: wsId,
        family: 'claude',
        roles: ['qa'],
        sessionId: qaSession,
        primaryPaneId: PANE_OTHER
      })
      assert.notEqual(callsignSlotSuffix(qa.operatorLabel || ''), callsignSlotSuffix(reviewer.operatorLabel || ''))
      assert.notEqual(callsignSlotSuffix(qa.operatorLabel || ''), callsignSlotSuffix(dev.operatorLabel || ''))

      // Reaped reviewer A stays expired/non-dispatchable until verified pane recovery.
      const stillReaped = await service.getAgentInstanceByIdAsync(reviewer.id)
      assert.equal(stillReaped?.status, 'expired')
      assert.equal(stillReaped?.exitReason, BOUND_SESSION_PROCESS_DEAD_EXIT_REASON)
      assert.deepEqual(stillReaped?.roles, ['reviewer'])
      assert.equal(stillReaped?.operatorLabel, reviewer.operatorLabel)

      // Reviewer A recovers inside its bound pane via verified pane proof.
      const proof = await service.mintIdentityProofAsync({
        workspaceId: wsId,
        agentId: reviewer.id,
        tmuxPaneId: PANE_REVIEWER,
        hookSessionId: reviewerSession,
        callerPid: process.pid
      })
      assert.equal(proof.ok, true, JSON.stringify(proof))
      if (!proof.ok) return
      const adopted = await service.adoptIdentityProofAsync({
        workspaceId: wsId,
        agentId: reviewer.id,
        proof: proof.proof
      })
      assert.deepEqual(adopted, { ok: true, runtimeSessionId: reviewerSession })

      // Returning owner keeps original id, callsign, role, and pane; dev B also stays intact.
      const recoveredReviewer = await service.getAgentInstanceByIdAsync(reviewer.id)
      const persistedDev = await service.getAgentInstanceByIdAsync(dev.id)
      assert.equal(recoveredReviewer?.status, 'active')
      assert.equal(recoveredReviewer?.id, reviewer.id)
      assert.equal(recoveredReviewer?.operatorLabel, reviewer.operatorLabel)
      assert.deepEqual(recoveredReviewer?.roles, ['reviewer'])
      assert.equal((await service.getTerminalBinding(reviewer.id, wsId))?.status, 'live')
      assert.equal((await service.getTerminalBinding(reviewer.id, wsId))?.tmuxPaneId, PANE_REVIEWER)

      assert.equal(persistedDev?.status, 'active')
      assert.equal(persistedDev?.operatorLabel, dev.operatorLabel)
      assert.deepEqual(persistedDev?.roles, ['dev'])
      assert.equal((await service.getTerminalBinding(dev.id, wsId))?.tmuxPaneId, PANE_DEV)
    })
  })

  test(`${engine}: verified return after 24h reservation expiry reallocates a colliding callsign while preserving identity, roles, and panes`, async (t) => {
    await withIsolatedFixture(engine, t, async ({ service, wsId, reapDeadBoundProcess }) => {
      const reviewerSession = `sess-late-rev-${engine}`
      const reviewer = await service.registerAgentInstance({
        workspaceId: wsId,
        family: 'codex',
        roles: ['reviewer'],
        sessionId: reviewerSession,
        primaryPaneId: PANE_REVIEWER
      })
      await service.startRuntimeSessionAsync({
        workspaceId: wsId,
        agentId: reviewer.id,
        sessionId: reviewerSession,
        primaryPaneId: PANE_REVIEWER,
        tmuxSessionName: 'tns-synth'
      })
      assert.equal(callsignSlotSuffix(reviewer.operatorLabel || ''), 'alpha')

      await reapDeadBoundProcess(reviewer.id, reviewerSession)

      // Advance past the 24-hour reservation cutoff and let dev B legitimately acquire -alpha.
      const pastWindow = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString()
      await runSql(service, 'UPDATE agent_instances SET expires_at = ? WHERE id = ?', [pastWindow, reviewer.id])

      const devSession = `sess-late-dev-${engine}`
      const dev = await service.registerAgentInstance({
        workspaceId: wsId,
        family: 'codex',
        roles: ['dev'],
        sessionId: devSession,
        primaryPaneId: PANE_DEV
      })
      await service.startRuntimeSessionAsync({
        workspaceId: wsId,
        agentId: dev.id,
        sessionId: devSession,
        primaryPaneId: PANE_DEV,
        tmuxSessionName: 'tns-synth'
      })
      assert.equal(callsignSlotSuffix(dev.operatorLabel || ''), 'alpha')

      // Reviewer A now returns in PANE_REVIEWER via verified pane proof after -alpha was reallocated.
      const proof = await service.mintIdentityProofAsync({
        workspaceId: wsId,
        agentId: reviewer.id,
        tmuxPaneId: PANE_REVIEWER,
        hookSessionId: reviewerSession,
        callerPid: process.pid
      })
      assert.equal(proof.ok, true, JSON.stringify(proof))
      if (!proof.ok) return
      const adopted = await service.adoptIdentityProofAsync({
        workspaceId: wsId,
        agentId: reviewer.id,
        proof: proof.proof
      })
      assert.deepEqual(adopted, { ok: true, runtimeSessionId: reviewerSession })

      // Both active owners remain distinct, with original IDs, roles, and panes preserved, and no duplicate callsign.
      const recoveredReviewer = await service.getAgentInstanceByIdAsync(reviewer.id)
      const persistedDev = await service.getAgentInstanceByIdAsync(dev.id)
      assert.equal(recoveredReviewer?.status, 'active')
      assert.equal(recoveredReviewer?.id, reviewer.id)
      assert.deepEqual(recoveredReviewer?.roles, ['reviewer'])
      assert.notEqual(recoveredReviewer?.operatorLabel, dev.operatorLabel)
      assert.notEqual(callsignSlotSuffix(recoveredReviewer?.operatorLabel || ''), 'alpha')
      assert.equal(recoveredReviewer?.displayName, recoveredReviewer?.operatorLabel)
      assert.equal((recoveredReviewer?.metadata as Record<string, unknown> | undefined)?.operatorCallsign, recoveredReviewer?.operatorLabel)
      assert.equal((recoveredReviewer?.metadata as Record<string, unknown> | undefined)?.operatorLabel, recoveredReviewer?.operatorLabel)
      assert.equal((await service.getTerminalBinding(reviewer.id, wsId))?.tmuxPaneId, PANE_REVIEWER)
      assert.equal((await service.getTerminalBinding(reviewer.id, wsId))?.status, 'live')

      assert.equal(persistedDev?.status, 'active')
      assert.equal(persistedDev?.id, dev.id)
      assert.equal(callsignSlotSuffix(persistedDev?.operatorLabel || ''), 'alpha')
      assert.deepEqual(persistedDev?.roles, ['dev'])
      assert.equal((await service.getTerminalBinding(dev.id, wsId))?.tmuxPaneId, PANE_DEV)
    })
  })

  test(`${engine}: cross-family incumbent keeps reallocated callsign when returning pane title retains stale pre-expiry label`, async (t) => {
    await withIsolatedFixture(engine, t, async ({ service, wsId, setPaneTitle, reapDeadBoundProcess }) => {
      const reviewerSession = `sess-cross-rev-${engine}`
      const reviewer = await service.registerAgentInstance({
        workspaceId: wsId,
        family: 'codex',
        roles: ['reviewer'],
        sessionId: reviewerSession,
        primaryPaneId: PANE_REVIEWER
      })
      const originalLabel = reviewer.operatorLabel || ''
      assert.equal(callsignSlotSuffix(originalLabel), 'alpha')
      setPaneTitle(PANE_REVIEWER, `${originalLabel} [reviewer]`)
      await service.startRuntimeSessionAsync({
        workspaceId: wsId,
        agentId: reviewer.id,
        sessionId: reviewerSession,
        primaryPaneId: PANE_REVIEWER,
        tmuxSessionName: 'tns-synth'
      })

      await reapDeadBoundProcess(reviewer.id, reviewerSession)

      // Advance past the 24h cutoff and let a DIFFERENT family (claude) claim the -alpha slot.
      const pastWindow = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString()
      await runSql(service, 'UPDATE agent_instances SET expires_at = ? WHERE id = ?', [pastWindow, reviewer.id])

      const devSession = `sess-cross-dev-${engine}`
      const dev = await service.registerAgentInstance({
        workspaceId: wsId,
        family: 'claude',
        roles: ['dev'],
        sessionId: devSession,
        primaryPaneId: PANE_OTHER
      })
      await service.startRuntimeSessionAsync({
        workspaceId: wsId,
        agentId: dev.id,
        sessionId: devSession,
        primaryPaneId: PANE_OTHER,
        tmuxSessionName: 'tns-synth'
      })
      assert.equal(dev.family, 'claude')
      assert.equal(callsignSlotSuffix(dev.operatorLabel || ''), 'alpha')
      assert.notEqual(dev.operatorLabel, originalLabel)

      // Returning codex pane still holds its stale pre-expiry #{pane_title} ("cx-...-alpha [reviewer]").
      setPaneTitle(PANE_REVIEWER, `${originalLabel} [reviewer]`)
      const proof = await service.mintIdentityProofAsync({
        workspaceId: wsId,
        agentId: reviewer.id,
        tmuxPaneId: PANE_REVIEWER,
        hookSessionId: reviewerSession,
        callerPid: process.pid
      })
      assert.equal(proof.ok, true, JSON.stringify(proof))
      if (!proof.ok) return
      const adopted = await service.adoptIdentityProofAsync({
        workspaceId: wsId,
        agentId: reviewer.id,
        proof: proof.proof
      })
      assert.deepEqual(adopted, { ok: true, runtimeSessionId: reviewerSession })

      // Re-running startRuntimeSessionAsync with the unchanged native pane title must also keep -beta.
      await service.startRuntimeSessionAsync({
        workspaceId: wsId,
        agentId: reviewer.id,
        sessionId: reviewerSession,
        primaryPaneId: PANE_REVIEWER,
        tmuxSessionName: 'tns-synth'
      })

      const recoveredReviewer = await service.getAgentInstanceByIdAsync(reviewer.id)
      const persistedDev = await service.getAgentInstanceByIdAsync(dev.id)
      assert.equal(recoveredReviewer?.status, 'active')
      assert.equal(recoveredReviewer?.id, reviewer.id)
      assert.deepEqual(recoveredReviewer?.roles, ['reviewer'])
      assert.notEqual(recoveredReviewer?.operatorLabel, originalLabel)
      assert.notEqual(callsignSlotSuffix(recoveredReviewer?.operatorLabel || ''), 'alpha')
      assert.equal(recoveredReviewer?.displayName, recoveredReviewer?.operatorLabel)
      assert.equal((recoveredReviewer?.metadata as Record<string, unknown> | undefined)?.operatorCallsign, recoveredReviewer?.operatorLabel)
      assert.equal((recoveredReviewer?.metadata as Record<string, unknown> | undefined)?.operatorLabel, recoveredReviewer?.operatorLabel)

      const reviewerBinding = await service.getTerminalBinding(reviewer.id, wsId)
      assert.equal(reviewerBinding?.tmuxPaneId, PANE_REVIEWER)
      assert.equal(reviewerBinding?.status, 'live')
      assert.equal(reviewerBinding?.paneTitle, `${recoveredReviewer?.operatorLabel} [reviewer]`)

      assert.equal(persistedDev?.status, 'active')
      assert.equal(persistedDev?.id, dev.id)
      assert.equal(callsignSlotSuffix(persistedDev?.operatorLabel || ''), 'alpha')
      assert.deepEqual(persistedDev?.roles, ['dev'])
      assert.equal((await service.getTerminalBinding(dev.id, wsId))?.tmuxPaneId, PANE_OTHER)
    })
  })

  test(`${engine}: explicit incumbent operator label (oncall-alpha) blocks stale pane title revert during recovery`, async (t) => {
    await withIsolatedFixture(engine, t, async ({ service, wsId, setPaneTitle, reapDeadBoundProcess }) => {
      const reviewerSession = `sess-explicit-rev-${engine}`
      const reviewer = await service.registerAgentInstance({
        workspaceId: wsId,
        family: 'codex',
        roles: ['reviewer'],
        sessionId: reviewerSession,
        primaryPaneId: PANE_REVIEWER
      })
      const originalLabel = reviewer.operatorLabel || ''
      assert.equal(callsignSlotSuffix(originalLabel), 'alpha')
      setPaneTitle(PANE_REVIEWER, `${originalLabel} [reviewer]`)
      await service.startRuntimeSessionAsync({
        workspaceId: wsId,
        agentId: reviewer.id,
        sessionId: reviewerSession,
        primaryPaneId: PANE_REVIEWER,
        tmuxSessionName: 'tns-synth'
      })

      await reapDeadBoundProcess(reviewer.id, reviewerSession)

      // Advance past the 24h cutoff and let an explicit-label incumbent ("oncall-alpha") take -alpha.
      const pastWindow = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString()
      await runSql(service, 'UPDATE agent_instances SET expires_at = ? WHERE id = ?', [pastWindow, reviewer.id])

      const devSession = `sess-explicit-dev-${engine}`
      const dev = await service.registerAgentInstance({
        workspaceId: wsId,
        family: 'claude',
        roles: ['dev'],
        sessionId: devSession,
        primaryPaneId: PANE_OTHER,
        metadata: { operatorCallsign: 'oncall-alpha' }
      })
      await service.startRuntimeSessionAsync({
        workspaceId: wsId,
        agentId: dev.id,
        sessionId: devSession,
        primaryPaneId: PANE_OTHER,
        tmuxSessionName: 'tns-synth'
      })
      assert.equal(dev.operatorLabel, 'oncall-alpha')
      assert.equal(dev.displayName, 'oncall-alpha')
      assert.equal(callsignSlotSuffix(dev.operatorLabel || ''), 'alpha')

      // Returning codex pane still holds its stale pre-expiry #{pane_title} ("cx-...-alpha [reviewer]").
      setPaneTitle(PANE_REVIEWER, `${originalLabel} [reviewer]`)
      const proof = await service.mintIdentityProofAsync({
        workspaceId: wsId,
        agentId: reviewer.id,
        tmuxPaneId: PANE_REVIEWER,
        hookSessionId: reviewerSession,
        callerPid: process.pid
      })
      assert.equal(proof.ok, true, JSON.stringify(proof))
      if (!proof.ok) return
      const adopted = await service.adoptIdentityProofAsync({
        workspaceId: wsId,
        agentId: reviewer.id,
        proof: proof.proof
      })
      assert.deepEqual(adopted, { ok: true, runtimeSessionId: reviewerSession })

      // Re-entry with the unchanged stale pane title also preserves the reallocated -beta callsign.
      await service.startRuntimeSessionAsync({
        workspaceId: wsId,
        agentId: reviewer.id,
        sessionId: reviewerSession,
        primaryPaneId: PANE_REVIEWER,
        tmuxSessionName: 'tns-synth'
      })

      const recoveredReviewer = await service.getAgentInstanceByIdAsync(reviewer.id)
      const persistedDev = await service.getAgentInstanceByIdAsync(dev.id)
      assert.equal(recoveredReviewer?.status, 'active')
      assert.equal(recoveredReviewer?.id, reviewer.id)
      assert.deepEqual(recoveredReviewer?.roles, ['reviewer'])
      assert.notEqual(recoveredReviewer?.operatorLabel, originalLabel)
      assert.notEqual(callsignSlotSuffix(recoveredReviewer?.operatorLabel || ''), 'alpha')
      assert.equal(recoveredReviewer?.displayName, recoveredReviewer?.operatorLabel)
      assert.equal((recoveredReviewer?.metadata as Record<string, unknown> | undefined)?.operatorCallsign, recoveredReviewer?.operatorLabel)
      assert.equal((recoveredReviewer?.metadata as Record<string, unknown> | undefined)?.operatorLabel, recoveredReviewer?.operatorLabel)

      const reviewerBinding = await service.getTerminalBinding(reviewer.id, wsId)
      assert.equal(reviewerBinding?.tmuxPaneId, PANE_REVIEWER)
      assert.equal(reviewerBinding?.status, 'live')
      assert.equal(reviewerBinding?.paneTitle, `${recoveredReviewer?.operatorLabel} [reviewer]`)

      assert.equal(persistedDev?.status, 'active')
      assert.equal(persistedDev?.id, dev.id)
      assert.equal(persistedDev?.operatorLabel, 'oncall-alpha')
      assert.deepEqual(persistedDev?.roles, ['dev'])
      assert.equal((await service.getTerminalBinding(dev.id, wsId))?.tmuxPaneId, PANE_OTHER)
    })
  })

  test(`${engine}: released incumbent suffix permits deliberate pane-title adoption while active incumbent and historical exact labels stay blocked`, async (t) => {
    await withIsolatedFixture(engine, t, async ({ service, wsId, setPaneTitle, reapDeadBoundProcess }) => {
      const reviewerSession = `sess-release-rev-${engine}`
      const reviewer = await service.registerAgentInstance({
        workspaceId: wsId,
        family: 'codex',
        roles: ['reviewer'],
        sessionId: reviewerSession,
        primaryPaneId: PANE_REVIEWER
      })
      const initialLabel = reviewer.operatorLabel || ''
      assert.equal(callsignSlotSuffix(initialLabel), 'alpha')
      await service.startRuntimeSessionAsync({
        workspaceId: wsId,
        agentId: reviewer.id,
        sessionId: reviewerSession,
        primaryPaneId: PANE_REVIEWER,
        tmuxSessionName: 'tns-synth'
      })

      // Active explicit-label incumbent holding -gamma blocks adopting cx-ws-synth-gamma.
      const incumbentSession = `sess-release-inc-${engine}`
      const incumbent = await service.registerAgentInstance({
        workspaceId: wsId,
        family: 'claude',
        roles: ['dev'],
        sessionId: incumbentSession,
        primaryPaneId: PANE_OTHER,
        metadata: { operatorCallsign: 'oncall-gamma' }
      })
      await service.startRuntimeSessionAsync({
        workspaceId: wsId,
        agentId: incumbent.id,
        sessionId: incumbentSession,
        primaryPaneId: PANE_OTHER,
        tmuxSessionName: 'tns-synth'
      })

      // Retired historical owner holding exact cx-ws-synth-delta permanently blocks that exact label.
      const historicalSession = `sess-release-hist-${engine}`
      const historicalExact = await service.registerAgentInstance({
        workspaceId: wsId,
        family: 'codex',
        roles: ['dev'],
        sessionId: historicalSession,
        primaryPaneId: PANE_DEV,
        metadata: { operatorCallsign: 'cx-ws-synth-delta' }
      })
      assert.equal(await service.unregisterAgentInstanceAsync(historicalExact.id, 'exit'), true)

      setPaneTitle(PANE_REVIEWER, 'cx-ws-synth-gamma [reviewer]')
      await service.startRuntimeSessionAsync({
        workspaceId: wsId,
        agentId: reviewer.id,
        sessionId: reviewerSession,
        primaryPaneId: PANE_REVIEWER,
        tmuxSessionName: 'tns-synth'
      })
      assert.equal((await service.getAgentInstanceByIdAsync(reviewer.id))?.operatorLabel, initialLabel)

      setPaneTitle(PANE_REVIEWER, 'cx-ws-synth-delta [reviewer]')
      await service.startRuntimeSessionAsync({
        workspaceId: wsId,
        agentId: reviewer.id,
        sessionId: reviewerSession,
        primaryPaneId: PANE_REVIEWER,
        tmuxSessionName: 'tns-synth'
      })
      assert.equal((await service.getAgentInstanceByIdAsync(reviewer.id))?.operatorLabel, initialLabel)

      // Once incumbent deliberately unregisters, -gamma is released and cx-ws-synth-gamma is adoptable.
      assert.equal(await service.unregisterAgentInstanceAsync(incumbent.id, 'exit'), true)
      setPaneTitle(PANE_REVIEWER, 'cx-ws-synth-gamma [reviewer]')
      await service.startRuntimeSessionAsync({
        workspaceId: wsId,
        agentId: reviewer.id,
        sessionId: reviewerSession,
        primaryPaneId: PANE_REVIEWER,
        tmuxSessionName: 'tns-synth'
      })
      const adoptedAfterExit = await service.getAgentInstanceByIdAsync(reviewer.id)
      assert.equal(adoptedAfterExit?.operatorLabel, 'cx-ws-synth-gamma')
      assert.equal(adoptedAfterExit?.displayName, 'cx-ws-synth-gamma')

      // An expired-and-aged-out incumbent on -echo also releases the suffix for deliberate adoption.
      const agedSession = `sess-release-aged-${engine}`
      const agedIncumbent = await service.registerAgentInstance({
        workspaceId: wsId,
        family: 'claude',
        roles: ['dev'],
        sessionId: agedSession,
        primaryPaneId: PANE_OTHER,
        metadata: { operatorCallsign: 'oncall-echo' }
      })
      await service.startRuntimeSessionAsync({
        workspaceId: wsId,
        agentId: agedIncumbent.id,
        sessionId: agedSession,
        primaryPaneId: PANE_OTHER,
        tmuxSessionName: 'tns-synth'
      })
      await reapDeadBoundProcess(agedIncumbent.id, agedSession)
      const pastWindow = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString()
      await runSql(service, 'UPDATE agent_instances SET expires_at = ? WHERE id = ?', [pastWindow, agedIncumbent.id])

      setPaneTitle(PANE_REVIEWER, 'cx-ws-synth-echo [reviewer]')
      await service.startRuntimeSessionAsync({
        workspaceId: wsId,
        agentId: reviewer.id,
        sessionId: reviewerSession,
        primaryPaneId: PANE_REVIEWER,
        tmuxSessionName: 'tns-synth'
      })
      const adoptedAfterExpiry = await service.getAgentInstanceByIdAsync(reviewer.id)
      assert.equal(adoptedAfterExpiry?.operatorLabel, 'cx-ws-synth-echo')
      assert.equal(adoptedAfterExpiry?.displayName, 'cx-ws-synth-echo')
    })
  })

  test(`${engine}: intentional unregister, genuine supersession, and reservation expiry free the callsign`, async (t) => {
    await withIsolatedFixture(engine, t, async ({ service, wsId, reapDeadBoundProcess }) => {
      // 1. Intentional unregister frees a process-dead agent's slot immediately.
      const s1 = `sess-free-exit-${engine}`
      const a1 = await service.registerAgentInstance({
        workspaceId: wsId,
        family: 'codex',
        roles: ['reviewer'],
        sessionId: s1,
        primaryPaneId: PANE_REVIEWER
      })
      await service.startRuntimeSessionAsync({
        workspaceId: wsId,
        agentId: a1.id,
        sessionId: s1,
        primaryPaneId: PANE_REVIEWER,
        tmuxSessionName: 'tns-synth'
      })
      const alphaSlot = callsignSlotSuffix(a1.operatorLabel || '')
      assert.equal(alphaSlot, 'alpha')
      await reapDeadBoundProcess(a1.id, s1)
      assert.equal(await service.unregisterAgentInstanceAsync(a1.id, 'exit'), true)

      const afterExit = await service.registerAgentInstance({
        workspaceId: wsId,
        family: 'codex',
        roles: ['dev'],
        sessionId: `sess-after-exit-${engine}`,
        primaryPaneId: PANE_DEV
      })
      assert.equal(callsignSlotSuffix(afterExit.operatorLabel || ''), 'alpha')

      // Clean up afterExit so alpha is free again, then check genuine supersession via replaced binding.
      assert.equal(await service.unregisterAgentInstanceAsync(afterExit.id, 'exit'), true)
      const s2 = `sess-superseded-${engine}`
      const a2 = await service.registerAgentInstance({
        workspaceId: wsId,
        family: 'codex',
        roles: ['reviewer'],
        sessionId: s2,
        primaryPaneId: PANE_REVIEWER
      })
      await service.startRuntimeSessionAsync({
        workspaceId: wsId,
        agentId: a2.id,
        sessionId: s2,
        primaryPaneId: PANE_REVIEWER,
        tmuxSessionName: 'tns-synth'
      })
      assert.equal(callsignSlotSuffix(a2.operatorLabel || ''), 'alpha')
      await reapDeadBoundProcess(a2.id, s2)

      // Replacement on another callsign takes over a2's pane binding -> a2 is genuinely superseded.
      const replacementSession = `sess-repl-${engine}`
      const replacement = await service.registerAgentInstance({
        workspaceId: wsId,
        family: 'codex',
        roles: ['reviewer'],
        sessionId: replacementSession,
        metadata: { operatorCallsign: `cx-synth-gamma` }
      })
      await runSql(
        service,
        "UPDATE terminal_bindings SET status = 'replaced', replaced_by_agent_id = ? WHERE agent_id = ?",
        [replacement.id, a2.id]
      )
      const afterSupersession = await service.registerAgentInstance({
        workspaceId: wsId,
        family: 'codex',
        roles: ['dev'],
        sessionId: `sess-after-sup-${engine}`,
        primaryPaneId: PANE_DEV
      })
      assert.equal(callsignSlotSuffix(afterSupersession.operatorLabel || ''), 'alpha')

      // 3. Reservation expiry (older than 24h) frees a process-dead slot.
      assert.equal(await service.unregisterAgentInstanceAsync(replacement.id, 'exit'), true)
      assert.equal(await service.unregisterAgentInstanceAsync(afterSupersession.id, 'exit'), true)
      const s3 = `sess-aged-${engine}`
      const a3 = await service.registerAgentInstance({
        workspaceId: wsId,
        family: 'codex',
        roles: ['reviewer'],
        sessionId: s3,
        primaryPaneId: PANE_REVIEWER
      })
      await service.startRuntimeSessionAsync({
        workspaceId: wsId,
        agentId: a3.id,
        sessionId: s3,
        primaryPaneId: PANE_REVIEWER,
        tmuxSessionName: 'tns-synth'
      })
      assert.equal(callsignSlotSuffix(a3.operatorLabel || ''), 'alpha')
      await reapDeadBoundProcess(a3.id, s3)
      const pastWindow = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString()
      await runSql(service, 'UPDATE agent_instances SET expires_at = ? WHERE id = ?', [pastWindow, a3.id])

      const afterExpiry = await service.registerAgentInstance({
        workspaceId: wsId,
        family: 'codex',
        roles: ['dev'],
        sessionId: `sess-after-aged-${engine}`,
        primaryPaneId: PANE_DEV
      })
      assert.equal(callsignSlotSuffix(afterExpiry.operatorLabel || ''), 'alpha')
    })
  })
}
