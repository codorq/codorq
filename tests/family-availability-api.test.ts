import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/core/service.js'
import { computeAttention } from '../src/core/attention.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { startWebServer } from '../src/web/server.js'

// Two server-side behaviours the operator surfaces depend on:
//
// A provider suppression is a record in workspace metadata, not a property of a live agent. The
// attention pass used to require a live agent of the suppressed family before it would report one,
// so a family-wide suppression disappeared from Attention at the exact moment it was most complete
// — every agent of that family gone. It is reported from the record now.
//
// And the family pause had no read route at all: an operator could disable a family and then find
// no surface that said so, which is how a deliberate policy decision came to look like an
// unexplained dispatch failure.

function backupEnv(keys: string[]): Array<[string, string | undefined]> {
  return keys.map((key) => [key, process.env[key]] as [string, string | undefined])
}

function restoreEnv(entries: Array<[string, string | undefined]>) {
  for (const [key, value] of entries) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
}

test('a family-wide capacity suppression stays in Attention after its agents are gone', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: { enabled: false } as any
  })
  await service.init()
  await service.upsertWorkspaceAsync({ id: 'ws-cap', title: 'Capacity Workspace', paths: ['/tmp/ws-cap'] })

  const agent = await service.registerAgentInstance({
    workspaceId: 'ws-cap',
    family: 'claude',
    roles: ['dev'],
    sessionId: 'cap-session',
    metadata: { displayName: 'cl-cap-alpha' }
  })

  const reported = await service.reportProviderCapacityAsync({
    workspaceId: 'ws-cap',
    agentId: agent.id,
    output: 'You have reached your organization spend limit. Contact your admin.',
    source: 'bound_pane_capture'
  })
  assert.ok(reported.detected, 'the fixture text is recognised as a provider refusal')
  assert.equal(reported.suppression?.scope, 'family')

  const withAgent = await computeAttention({ service }, { workspaceId: 'ws-cap' })
  const live = withAgent.signals.find((signal) => signal.category === 'provider_capacity')
  assert.ok(live, 'the suppression is reported while an agent of the family is live')
  assert.equal(live.capacity?.scope, 'family')
  assert.equal(live.capacity?.family, 'claude')
  assert.equal(live.capacity?.subjectPresent, true)
  assert.equal(live.capacity?.agentId, agent.id)
  assert.equal(live.capacity?.clearRequired, true)
  assert.ok(live.primaryAction, 'a live subject can be inspected')

  // Every agent of the family leaves. The suppression itself was never cleared.
  await service.unregisterAgentInstanceAsync(agent.id)

  const withoutAgent = await computeAttention({ service }, { workspaceId: 'ws-cap' })
  const orphaned = withoutAgent.signals.find((signal) => signal.category === 'provider_capacity')
  assert.ok(orphaned, 'an uncleared suppression must not vanish with its agents')
  assert.equal(orphaned.capacity?.subjectPresent, false)
  assert.equal(orphaned.capacity?.family, 'claude')
  assert.equal(orphaned.primaryAction, undefined, 'there is no agent left to inspect')
  assert.match(orphaned.reason, /organization spend limit/)

  await service.clearProviderCapacitySuppressionAsync({ workspaceId: 'ws-cap', agentId: agent.id })
  const cleared = await computeAttention({ service }, { workspaceId: 'ws-cap' })
  assert.equal(
    cleared.signals.some((signal) => signal.category === 'provider_capacity'),
    false,
    'an explicit clear removes it without leaving a stale duplicate'
  )

  await db.close()
})

test('GET /api/admin/agent-family-availability reports configured and effective state', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-family-availability-'))
  const envBackup = backupEnv([
    'CODORQ_DIR',
    'CODORQ_DB_ENGINE',
    'NODE_ENV',
    'CODORQ_NAMESPACE',
    'CODORQ_EVENTS_ENABLED',
    'CODORQ_LOGGING_ENABLED',
    'CODORQ_WATCH_ENABLED',
    'CODORQ_SEMANTIC_ENABLED'
  ])

  try {
    process.env.CODORQ_DIR = dataDir
    process.env.CODORQ_DB_ENGINE = 'sqlite'
    process.env.NODE_ENV = 'test'
    process.env.CODORQ_NAMESPACE = 'work'
    process.env.CODORQ_EVENTS_ENABLED = 'false'
    process.env.CODORQ_LOGGING_ENABLED = 'false'
    process.env.CODORQ_WATCH_ENABLED = 'false'
    process.env.CODORQ_SEMANTIC_ENABLED = 'false'

    const db = await createTestMemoryDb({
      dataDir,
      dbPath: join(dataDir, 'memory.db'),
      memoryDir: join(dataDir, 'memory'),
      longTermMemoryPath: join(dataDir, 'MEMORY.md'),
      events: { enabled: false, dir: join(dataDir, 'events') },
      logging: { enabled: false, dir: join(dataDir, 'logs'), console: false, minLevel: 'info' },
      snapshots: { dir: join(dataDir, 'snapshots') }
    })
    const service = new MemoryService(db, {
      namespace: 'work',
      dataDir,
      eventLogger: undefined,
      policy: 'default',
      sensitivity: 'private',
      redactSensitive: false,
      semantic: { enabled: false } as any
    })
    await service.init()
    await service.upsertWorkspaceAsync({ id: 'ws-fam', title: 'Family Workspace', paths: [dataDir] })

    const runtime = await startWebServer({ host: '127.0.0.1', port: 0 })
    const base = `http://${runtime.host}:${runtime.port}`

    try {
      const initial = await (await fetch(`${base}/api/admin/agent-family-availability?workspaceId=ws-fam`)).json() as any
      assert.ok(initial.ok)
      assert.equal(initial.globalScopeSupported, true, 'globalScopeSupported is true with durable global policy')
      assert.equal(initial.appliesTo, 'future-dispatch')
      assert.ok(initial.families.length >= 3, 'every supported family is listed, not only the paused ones')
      for (const row of initial.families) {
        assert.equal(row.configured, 'inherit')
        assert.equal(row.effective, 'enabled')
        assert.equal(row.source, 'default')
      }

      const paused = await fetch(`${base}/api/workspaces/family-pause`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          workspaceId: 'ws-fam',
          family: 'claude',
          action: 'pause',
          reason: 'paused during the theme migration',
          until: '2026-09-10T08:00:00Z',
          updatedBy: 'admin'
        })
      })
      assert.equal(paused.status, 200)

      const disabled = await (await fetch(`${base}/api/admin/agent-family-availability?workspaceId=ws-fam`)).json() as any
      const claude = disabled.families.find((row: any) => row.family === 'claude')
      assert.equal(claude.configured, 'disabled')
      assert.equal(claude.effective, 'disabled')
      assert.equal(claude.source, 'workspace')
      assert.equal(claude.reason, 'paused during the theme migration')
      assert.equal(claude.until, '2026-09-10T08:00:00Z')
      assert.equal(claude.untilEnforced, false, 'nothing compares until against the clock, so it is not an expiry')
      assert.equal(claude.updatedBy, 'admin')
      const others = disabled.families.filter((row: any) => row.family !== 'claude')
      for (const row of others) assert.equal(row.effective, 'enabled', 'one family disabled does not disable the rest')

      await fetch(`${base}/api/workspaces/family-pause`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ workspaceId: 'ws-fam', family: 'claude', action: 'resume' })
      })
      const resumed = await (await fetch(`${base}/api/admin/agent-family-availability?workspaceId=ws-fam`)).json() as any
      const claudeAgain = resumed.families.find((row: any) => row.family === 'claude')
      assert.equal(claudeAgain.configured, 'inherit')
      assert.equal(claudeAgain.effective, 'enabled')
      assert.equal(claudeAgain.reason, undefined)

      // --- Global policy & precedence matrix coverage (AC1, AC2, finding e8308274) ---
      // 1. Globally disable codex
      const setGlobalRes = await fetch(`${base}/api/agent-family-policy`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-operator-authority': 'true' },
        body: JSON.stringify({
          scope: 'global',
          family: 'codex',
          enabled: false,
          reason: 'global operator maintenance'
        })
      })
      assert.equal(setGlobalRes.status, 200)

      const afterGlobalDisable = await (await fetch(`${base}/api/admin/agent-family-availability?workspaceId=ws-fam`)).json() as any
      const codexGlobalDisabled = afterGlobalDisable.families.find((r: any) => r.family === 'codex')
      assert.equal(codexGlobalDisabled.effective, 'disabled')
      assert.equal(codexGlobalDisabled.source, 'global')
      assert.equal(codexGlobalDisabled.reason, 'global operator maintenance')

      // 2. Attempting a workspace 'enabled' override CANNOT bypass global disable (AC2)
      const setWsOverrideRes = await fetch(`${base}/api/agent-family-policy`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-operator-authority': 'true' },
        body: JSON.stringify({
          scope: 'workspace',
          workspaceId: 'ws-fam',
          family: 'codex',
          mode: 'enabled'
        })
      })
      assert.equal(setWsOverrideRes.status, 200)

      const afterWsOverride = await (await fetch(`${base}/api/admin/agent-family-availability?workspaceId=ws-fam`)).json() as any
      const codexOverridden = afterWsOverride.families.find((r: any) => r.family === 'codex')
      assert.equal(codexOverridden.configured, 'enabled', 'workspace configured as enabled')
      assert.equal(codexOverridden.effective, 'disabled', 'global disable remains authoritative (effective disabled)')
      assert.equal(codexOverridden.source, 'global')

      // 3. Re-enable codex globally; workspace configured 'enabled' now takes effect
      const reEnableGlobalRes = await fetch(`${base}/api/agent-family-policy`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-operator-authority': 'true' },
        body: JSON.stringify({
          scope: 'global',
          family: 'codex',
          enabled: true
        })
      })
      assert.equal(reEnableGlobalRes.status, 200)

      const afterGlobalReenabled = await (await fetch(`${base}/api/admin/agent-family-availability?workspaceId=ws-fam`)).json() as any
      const codexNowEnabled = afterGlobalReenabled.families.find((r: any) => r.family === 'codex')
      assert.equal(codexNowEnabled.configured, 'enabled')
      assert.equal(codexNowEnabled.effective, 'enabled')
      assert.equal(codexNowEnabled.source, 'workspace')

      // 4. Return workspace to inherit
      await fetch(`${base}/api/agent-family-policy`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-operator-authority': 'true' },
        body: JSON.stringify({
          scope: 'workspace',
          workspaceId: 'ws-fam',
          family: 'codex',
          mode: 'inherit'
        })
      })
      const finalCheck = await (await fetch(`${base}/api/admin/agent-family-availability?workspaceId=ws-fam`)).json() as any
      const codexFinal = finalCheck.families.find((r: any) => r.family === 'codex')
      assert.equal(codexFinal.configured, 'inherit')
      assert.equal(codexFinal.effective, 'enabled')
      assert.equal(codexFinal.source, 'default')

      const missing = await fetch(`${base}/api/admin/agent-family-availability`)
      assert.equal(missing.status, 400)
      const unknown = await fetch(`${base}/api/admin/agent-family-availability?workspaceId=nope`)
      assert.equal(unknown.status, 404)
    } finally {
      await runtime.close()
      await db.close()
    }
  } finally {
    restoreEnv(envBackup)
    rmSync(dataDir, { recursive: true, force: true })
  }
})
