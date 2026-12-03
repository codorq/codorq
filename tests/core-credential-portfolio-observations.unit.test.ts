import assert from 'node:assert/strict'
import test from 'node:test'
import { isFreshPortfolioObservation, probePortfolioPid, writePortfolioObservations, observePortfolioFromHost } from '../src/core/credentials/portfolio-observations.js'

import { withCoreExecution } from '../src/core/credentials/execution-context.js'
import type { CorePrincipal } from '../src/core/credentials/types.js'

const target = { agentId: 'a', sessionId: 's', pid: 42, workspaceId: 'w', namespace: 'n' }
const observation = { ...target, result: 'alive' as const, observedAt: 200000 }
test('portfolio host probe maps success EPERM ESRCH and unknown without native calls', () => {
  assert.equal(probePortfolioPid(42, () => {}), 'alive')
  for (const [code, result] of [['EPERM', 'alive'], ['ESRCH', 'dead'], ['EINVAL', 'unknown']]) {
    assert.equal(probePortfolioPid(42, () => { throw { code } }), result)
  }
})
test('portfolio advisory observation uses exact identity scope and strict freshness', () => {
  assert.equal(isFreshPortfolioObservation(observation, target, 200000), true)
  for (const observedAt of [200001, 20000, 19999, NaN]) assert.equal(isFreshPortfolioObservation({ ...observation, observedAt }, target, 200000), false)
  for (const key of ['agentId', 'sessionId', 'workspaceId', 'namespace'] as const) assert.equal(isFreshPortfolioObservation(observation, { ...target, [key]: 'other' }, 200000), false)
  assert.equal(isFreshPortfolioObservation(observation, { ...target, pid: 43 }, 200000), false)
  assert.equal(isFreshPortfolioObservation({ ...observation, result: 'dead' }, target, 200000), false)
})
test('portfolio host refuses oversized or mismatched complete roster before effects', async () => {
  let effects = 0
  const ports = { probe: () => { effects++ }, write: async () => { effects++ }, now: () => 200000 }
  await assert.rejects(writePortfolioObservations(target, Array.from({ length: 257 }, () => target), ports))
  await assert.rejects(writePortfolioObservations(target, [{ ...target, namespace: 'other' }], ports))
  assert.equal(effects, 0)
  await writePortfolioObservations(target, [target], ports)
  assert.equal(effects, 2)
})

test('core execution refuses host observation writer before any probe or write', async () => {
  const principal: CorePrincipal = {
    credentialId: 'fixture', credentialExpiresAt: Number.MAX_SAFE_INTEGER, transportId: 'fixture', bindingGeneration: 1,
    actor: { installationId: 'fixture', workspaceId: 'w', namespace: 'n', agentId: 'a', runtimeSessionId: 's', family: 'codex', generation: 1, mode: 'core-credential' },
    scopes: [], roles: ['dev'], roleCeiling: ['dev']
  }
  let effects = 0
  await assert.rejects(withCoreExecution(principal, () => writePortfolioObservations(target, [target], {
    probe: () => { effects++ }, write: async () => { effects++ }, now: () => 200000
  })), { message: 'policy_denied' })
  assert.equal(effects, 0)
})

test('host observation adapter submits scoped monotonic statement using injected ports', async () => {
  let probes = 0
  const calls: { sql: string; values: unknown[] }[] = []
  await observePortfolioFromHost(target, [target], async (sql, values) => { calls.push({ sql, values }) },
    (pid, signal) => { assert.equal(pid, 42); assert.equal(signal, 0); probes++ }, () => 200000)
  assert.equal(probes, 1)
  assert.equal(calls.length, 1)
  assert.deepEqual(JSON.parse(calls[0].values[0] as string), [observation])
  assert.match(calls[0].sql, /JOIN workspaces w ON w.id = x\."workspaceId" AND w.namespace = x.namespace/)
  assert.match(calls[0].sql, /WHERE core_portfolio_observations.observed_at <= EXCLUDED.observed_at/)
})
