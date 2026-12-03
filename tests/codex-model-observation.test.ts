import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { refreshCodexModelFromPane } from '../src/core/codex-model-observation.js'
import { readCodexFooterProfile } from '../scripts/lib/codex-model.mjs'
import { syncAgentPaneTitle } from '../src/mcp/server.js'
import { resolveCapabilityTier, resolveCapabilityTierAsync, computeEffectiveCapabilityTier } from '../src/db/capability.js'
import { buildTestMemoryConfig, createTestMemoryDb } from './support/memory-db.js'

const footer = (model = 'GPT-6-Sol', effort = 'medium') => `  ${model} ${effort} · Context 51% used · weekly 24% left\n`

test('native current footer supplies model and effort atomically', () => {
  assert.deepEqual(readCodexFooterProfile(footer()), { model: 'gpt-6-sol', effortLevel: 'medium' })
  assert.deepEqual(readCodexFooterProfile(`conversation mentions gpt-6-luna high\n${footer('GPT-6.1-Sol', 'high')}`), { model: 'gpt-6.1-sol', effortLevel: 'high' })
  assert.deepEqual(readCodexFooterProfile(`\x1b[2m${footer()}\x1b[0m`), { model: 'gpt-6-sol', effortLevel: 'medium' })
})

for (const [name, text] of Object.entries({
  missing: '',
  transcript: 'operator switched to GPT-6-Sol medium',
  effortMissing: 'GPT-6-Sol · Context 51% used · weekly 24% left',
  unsupported: footer('custom-model', 'medium'),
  ambiguous: footer('GPT-6.1-Sol', 'high') + footer(),
  buried: footer() + 'assistant conversation after old footer',
  truncated: 'GPT-6-Sol medium · Context',
  invalidEffort: footer('GPT-6-Sol', 'whatever')
})) {
  test(`${name} footer is unknown without model inference`, () => {
    assert.equal(readCodexFooterProfile(text), null)
  })
}

async function fixture() {
  const port = Number(process.env.CODORQ_MODEL_OBSERVATION_TEST_PG_PORT || 0)
  const config = buildTestMemoryConfig(port ? {
    dbEngine: 'postgres', postgres: { host: '127.0.0.1', port, database: 'postgres' }
  } : {})
  const db = await createTestMemoryDb(config)
  const service = new MemoryService(db, config)
  await service.init()
  await service.upsertWorkspaceAsync({ id: 'ws-model', title: 'Model fixture', paths: ['/tmp/ws-model'] })
  const agent = await service.registerAgentInstance({
    workspaceId: 'ws-model', family: 'codex', roles: ['dev', 'reviewer', 'qa'],
    sessionId: 'same-session', model: 'gpt-6-luna', effortLevel: 'high'
  })
  await service.startRuntimeSessionAsync({ workspaceId: 'ws-model', agentId: agent.id, sessionId: 'same-session' })
  const runtime = service.getRuntimeSessionByIdAsync.bind(service)
  service.getRuntimeSessionByIdAsync = async (id) => {
    const session = await runtime(id)
    return session ? { ...session, primaryPaneId: '%900001' } : session
  }
  service.resolveOwnedPaneTitleTargetAsync = async () => '%900001'
  return { db, service, agent }
}

test('stale Luna registry follows 6.1 Sol then 6 Sol medium without identity or role changes', async () => {
  const { db, service, agent } = await fixture()
  const before = await service.getAgentInstanceByIdAsync(agent.id)
  const staleEnv = process.env.CODORQ_AGENT_MODEL
  process.env.CODORQ_AGENT_MODEL = 'gpt-6-luna-high'
  try {
    assert.equal(await refreshCodexModelFromPane(service, agent.workspaceId, agent.id, () => footer('GPT-6.1-Sol', 'high')), true)
    assert.equal((await service.getAgentInstanceByIdAsync(agent.id))?.model, 'gpt-6.1-sol')
    assert.equal(await refreshCodexModelFromPane(service, agent.workspaceId, agent.id, () => footer()), true)
    const after = await service.getAgentInstanceByIdAsync(agent.id)
    assert.equal(after?.model, 'gpt-6-sol')
    assert.equal(after?.metadata?.effortLevel, 'medium')
    assert.equal(after?.metadata?.modelSource, 'codex-native-footer')
    for (const key of ['id', 'sessionId', 'displayName', 'logicalName', 'registeredAt', 'workspaceId', 'isLead'] as const) {
      assert.equal(after?.[key], before?.[key], `${key} is preserved`)
    }
    assert.deepEqual(after?.roles, before?.roles)
    const adapter = db.getAdapter()
    const tier = (model: string | undefined) => adapter.engine === 'postgres'
      ? resolveCapabilityTierAsync('codex', model, adapter.requirePostgres())
      : Promise.resolve(resolveCapabilityTier('codex', model, adapter.requireSqlite()))
    assert.equal(await tier(after?.model), await tier('gpt-6-sol'))
    assert.notEqual(await tier(after?.model), await tier('gpt-6-luna'))
    assert.equal(computeEffectiveCapabilityTier({ modelTier: await tier(after?.model), harnessTier: 3, effortLevel: String(after?.metadata?.effortLevel) }),
      computeEffectiveCapabilityTier({ modelTier: await tier('gpt-6-sol'), harnessTier: 3, effortLevel: 'medium' }))
    const titles: string[] = []
    await syncAgentPaneTitle(agent, service, {
      setPaneTitleById: (_target, title) => { titles.push(title) },
      setPaneTitle: () => {}, setWezTermTitles: () => {}, verifyWezTermPaneForTmux: () => false
    }, [])
    assert.match(titles.at(-1) || '', /gpt-6-sol/)
    assert.doesNotMatch(titles.at(-1) || '', /luna|6\.1/)
    assert.equal(await refreshCodexModelFromPane(service, agent.workspaceId, agent.id, () => footer()), false, 'identical observation is a no-op')
    assert.equal(await refreshCodexModelFromPane(service, agent.workspaceId, agent.id, () => null), false)
    assert.equal((await service.getAgentInstanceByIdAsync(agent.id))?.model, 'gpt-6-sol', 'unknown evidence cannot overwrite known profile')
  } finally {
    if (staleEnv === undefined) delete process.env.CODORQ_AGENT_MODEL
    else process.env.CODORQ_AGENT_MODEL = staleEnv
    await db.close()
  }
})

test('lost ownership refuses capture, and ownership changed after capture refuses update', async () => {
  const { db, service, agent } = await fixture()
  try {
    let captures = 0
    service.resolveOwnedPaneTitleTargetAsync = async () => null
    assert.equal(await refreshCodexModelFromPane(service, agent.workspaceId, agent.id, () => { captures++; return footer() }), false)
    assert.equal(captures, 0)
    let proofs = 0
    service.resolveOwnedPaneTitleTargetAsync = async () => ++proofs === 1 ? '%900001' : null
    assert.equal(await refreshCodexModelFromPane(service, agent.workspaceId, agent.id, () => footer()), false)
    assert.equal((await service.getAgentInstanceByIdAsync(agent.id))?.model, 'gpt-6-luna')
  } finally { await db.close() }
})

test('a work-activity liveness touch before observation still refreshes the model', async () => {
  const { db, service, agent } = await fixture()
  try {
    await service.touchLivenessAsync('same-session', undefined, true)
    const before = await service.getAgentInstanceByIdAsync(agent.id)
    assert.equal(await refreshCodexModelFromPane(service, agent.workspaceId, agent.id, () => footer()), true)
    const after = await service.getAgentInstanceByIdAsync(agent.id)
    assert.equal(after?.model, 'gpt-6-sol')
    assert.equal(after?.metadata?.effortLevel, 'medium')
    assert.equal(after?.metadata?.modelSource, 'codex-native-footer')
    assert.equal(after?.sessionId, before?.sessionId)
    assert.equal(after?.metadata?.lastWorkActivityAt, before?.metadata?.lastWorkActivityAt)
    assert.deepEqual(after?.roles, before?.roles)
  } finally { await db.close() }
})

test('metadata whitespace cannot invalidate an otherwise unchanged observation snapshot', async () => {
  const { db, service, agent } = await fixture()
  try {
    const current = await service.getAgentInstanceByIdAsync(agent.id)
    const prettyMetadata = JSON.stringify(current?.metadata, null, 2)
    const adapter = db.getAdapter()
    if (adapter.engine === 'postgres') {
      await adapter.requirePostgres().query('UPDATE agent_instances SET metadata_json = $1 WHERE id = $2', [prettyMetadata, agent.id])
    } else {
      adapter.requireSqlite().prepare('UPDATE agent_instances SET metadata_json = ? WHERE id = ?').run(prettyMetadata, agent.id)
    }
    assert.equal(await refreshCodexModelFromPane(service, agent.workspaceId, agent.id, () => footer()), true)
    assert.equal((await service.getAgentInstanceByIdAsync(agent.id))?.model, 'gpt-6-sol')
  } finally { await db.close() }
})

test('concurrent newer model evidence wins the conditional database update', async () => {
  const { db, service, agent } = await fixture()
  try {
    let proofs = 0
    service.resolveOwnedPaneTitleTargetAsync = async () => {
      if (++proofs === 2) await service.updateAgentInstanceAsync({ agentId: agent.id, model: 'gpt-6.1-sol', effortLevel: 'max', metadata: { modelSource: 'newer-evidence' } })
      return '%900001'
    }
    assert.equal(await refreshCodexModelFromPane(service, agent.workspaceId, agent.id, () => footer()), false)
    const current = await service.getAgentInstanceByIdAsync(agent.id)
    assert.equal(current?.model, 'gpt-6.1-sol')
    assert.equal(current?.metadata?.effortLevel, 'max')
    assert.equal(current?.metadata?.modelSource, 'newer-evidence')
  } finally { await db.close() }
})


test('verified check-in observes before composing its model and effort; internal reads do not observe', async () => {
  const { db, service, agent } = await fixture()
  try {
    let observations = 0
    service.refreshCodexModelAsync = async (workspaceId, agentId) => {
      observations++
      return refreshCodexModelFromPane(service, workspaceId, agentId, () => footer())
    }
    const peerRead = await service.workspaceMyWork(agent.workspaceId, agent.id, 0, { callerVerified: false })
    assert.equal(peerRead.ok, true)
    assert.equal(observations, 0)
    // A public boolean alone is not a bound check-in and must not observe a native model.
    const unboundRead = await service.workspaceMyWork(agent.workspaceId, agent.id, 0, { callerVerified: true })
    assert.equal(unboundRead.ok, true)
    assert.equal(observations, 0)
    const transportId = 'model-observation-verified-transport'
    await service.bindMcpTransportSessionAsync({ transportSessionId: transportId, runtimeSessionId: 'same-session' })
    const bound = await service.getRuntimeSessionByMcpTransportIdAsync(transportId)
    assert.equal(bound?.agentId, agent.id)
    if (!bound) throw new Error('verified model fixture has no runtime binding')
    // Model capture stays synthetic; the service context comes from the recorded binding.
    const verifiedService = service.withMcpSession(transportId, undefined, bound.sessionId)
    verifiedService.refreshCodexModelAsync = service.refreshCodexModelAsync
    const ownRead = await verifiedService.workspaceMyWork(agent.workspaceId, agent.id, 0, { callerVerified: true })
    assert.equal(ownRead.ok, true)
    if (!ownRead.ok) return
    assert.equal(observations, 1)
    assert.equal(ownRead.model, 'gpt-6-sol')
    assert.equal(ownRead.effortLevel, 'medium')
    assert.equal(ownRead.agentId, agent.id)
  } finally { await db.close() }
})

test('foreign requested pane refuses capture even when the agent owns a different pane', async () => {
  const { db, service, agent } = await fixture()
  try {
    let captures = 0
    assert.equal(await refreshCodexModelFromPane(service, agent.workspaceId, agent.id, () => { captures++; return footer() }, '%900002'), false)
    assert.equal(captures, 0)
  } finally { await db.close() }
})

test('a session rotation fences an observation even when metadata has not changed', async () => {
  const { db, service, agent } = await fixture()
  try {
    const current = await service.getAgentInstanceByIdAsync(agent.id)
    await assert.rejects(service.updateAgentInstanceAsync({
      agentId: agent.id, model: 'gpt-6-sol', effortLevel: 'medium',
      expectedState: { metadataJson: JSON.stringify(current?.metadata), sessionId: 'different-session' }
    }), /superseded/)
    assert.equal((await service.getAgentInstanceByIdAsync(agent.id))?.model, 'gpt-6-luna')
  } finally { await db.close() }
})

for (const model of ['GPT-6-Astra', 'GPT-6-Luna', 'GPT-5.6-Terra', 'GPT-5.6-Luna', 'GPT-5.5']) {
  test(`supported picker footer ${model} is observed without inventing a model key`, () => {
    assert.deepEqual(readCodexFooterProfile(footer(model, 'high')), { model: model.toLowerCase(), effortLevel: 'high' })
  })
}
