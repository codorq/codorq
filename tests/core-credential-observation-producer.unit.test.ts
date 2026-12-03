import test from 'node:test'
import assert from 'node:assert/strict'
import { OBSERVATION_TARGET_SQL, runObservationProducer, type ObservationProducerPorts } from '../src/core/credentials/observation-producer.js'
import { PORTFOLIO_OBSERVATION_SCHEMA, PORTFOLIO_OBSERVATION_WRITE_SQL } from '../src/core/credentials/portfolio-observations.js'
import { CORE_CREDENTIAL_SCHEMA } from '../src/core/credentials/postgres-store.js'
import { withCoreExecution } from '../src/core/credentials/execution-context.js'
import type { CorePrincipal } from '../src/core/credentials/types.js'

const row = (changes: Record<string, unknown> = {}) => ({ workspaceId: 'w', namespace: 'work', agentId: 'a', sessionId: 's', pid: 123, fieldsValid: true, scopeValid: true, ...changes })
function fixture(rows: unknown[] = [row()]) {
  const calls: { client: number; sql: string; values?: unknown[] }[] = []
  const probes: number[] = [], logs: { event: string; fields: any }[] = [], writes: any[] = []
  let closed = false, time = 10000, connected = 0, released = 0, markers = 0
  let hook: (sql: string, values?: unknown[]) => void = () => {}
  const ports: ObservationProducerPorts = {
    engine: 'postgres', isClosed: () => closed, now: () => time,
    readMarker: async () => { markers++ },
    connect: async () => {
      const id = ++connected
      return { release: () => { released++ }, query: async (sql, values) => {
        calls.push({ client: id, sql, values }); hook(sql, values)
        if (sql === OBSERVATION_TARGET_SQL) return { rows, rowCount: rows.length }
        if (sql === PORTFOLIO_OBSERVATION_WRITE_SQL) writes.push(JSON.parse(values![0] as string))
        return { rows: [], rowCount: 0 }
      } }
    },
    probe: pid => { probes.push(pid) },
    log: (event, fields) => { logs.push({ event, fields }) }
  }
  return { ports, calls, probes, logs, writes, run: () => runObservationProducer(ports), close: () => { closed = true }, advance: (ms: number) => { time += ms }, hook: (fn: typeof hook) => { hook = fn }, counts: () => ({ connected, released, markers }) }
}
const principal: CorePrincipal = { credentialId: 'synthetic', credentialExpiresAt: 999999, roleCeiling: ['dev'], actor: { installationId: 'i', workspaceId: 'w', namespace: 'work', agentId: 'a', runtimeSessionId: 's', family: 'codex', generation: 1, mode: 'core-credential' }, scopes: ['work:read'], roles: ['dev'], transportId: 't', bindingGeneration: 1 }

test('schema composition and strict bounded projection retain canonical monotonic writer', () => {
  assert.ok(CORE_CREDENTIAL_SCHEMA.endsWith(PORTFOLIO_OBSERVATION_SCHEMA + '\n'))
  assert.match(OBSERVATION_TARGET_SQL, /s.id = ai.session_id AND s.agent_id = ai.id/)
  assert.match(OBSERVATION_TARGET_SQL, /s.workspace_id = ai.workspace_id/)
  assert.match(OBSERVATION_TARGET_SQL, /LIMIT 1025/)
  assert.equal((OBSERVATION_TARGET_SQL.match(/THEN (?:w.id|w.namespace|ai.id|ai.session_id) END/g) ?? []).length, 4)
  assert.match(OBSERVATION_TARGET_SQL, /false\) AS "scopeValid"/)
  assert.match(PORTFOLIO_OBSERVATION_WRITE_SQL, /observed_at <= EXCLUDED.observed_at/)
  assert.match(PORTFOLIO_OBSERVATION_WRITE_SQL, /s.agent_id = ai.id AND s.workspace_id = ai.workspace_id/)
})

test('engine, closed and credential-principal gates prevent marker/pool/probe work', async () => {
  const sqlite = fixture(); sqlite.ports.engine = 'sqlite'; await sqlite.run()
  const closed = fixture(); closed.close(); await closed.run()
  const core = fixture(); await withCoreExecution(principal, core.run)
  for (const f of [sqlite, closed, core]) {
    assert.deepEqual(f.counts(), { connected: 0, released: 0, markers: 0 }); assert.equal(f.probes.length, 0)
  }
})

test('only ENOENT means absent; other marker errors refuse without raw error logging', async () => {
  for (const code of ['ENOENT', 'EACCES']) {
    const f = fixture(); f.ports.readMarker = async () => { throw Object.assign(new Error('sensitive fixture route'), { code }) }; await f.run()
    assert.equal(f.calls.length, 0)
    assert.equal(f.logs.length, code === 'ENOENT' ? 0 : 1)
    assert.equal(JSON.stringify(f.logs).includes('sensitive'), false)
  }
})

test('owned service clients isolate bounded read and scoped write transactions', async () => {
  const f = fixture(); await f.run()
  assert.deepEqual(f.probes, [123]); assert.equal(f.writes.length, 1)
  assert.deepEqual(f.counts(), { connected: 2, released: 2, markers: 1 })
  assert.deepEqual(f.calls.filter(c => c.client === 1).map(c => c.sql), ['BEGIN READ ONLY', "SET LOCAL statement_timeout = '1000ms'", OBSERVATION_TARGET_SQL, 'COMMIT'])
  assert.deepEqual(f.calls.filter(c => c.client === 2).map(c => c.sql), ['BEGIN', "SET LOCAL statement_timeout = '1000ms'", PORTFOLIO_OBSERVATION_WRITE_SQL, 'COMMIT'])
  assert.deepEqual(f.writes[0][0], { workspaceId: 'w', namespace: 'work', agentId: 'a', sessionId: 's', pid: 123, result: 'alive', observedAt: 10000 })
})

test('1025 sentinel and unknown/global malformed scope refuse whole tick before probes', async () => {
  for (const rows of [Array.from({ length: 1025 }, (_, i) => row({ agentId: `a${i}` })), [row(), row({ workspaceId: null })], [row(), null], [row(), row({ fieldsValid: null })], [row({ workspaceId: 'x'.repeat(201) })]]) {
    const f = fixture(rows); await f.run(); assert.equal(f.probes.length, 0); assert.equal(f.writes.length, 0)
    assert.equal(f.logs[0].event, 'observation_tick_refused')
    assert.equal(JSON.stringify(f.logs).includes('x'.repeat(201)), false)
  }
})

test('257 workspace candidates refuse that workspace while other scopes proceed', async () => {
  const f = fixture([...Array.from({ length: 257 }, (_, i) => row({ agentId: `a${i}` })), row({ workspaceId: 'other', agentId: 'b', pid: 456 })]); await f.run()
  assert.deepEqual(f.probes, [456]); assert.equal(f.writes.length, 1)
  assert.deepEqual(f.logs[0].fields, { reason: 'overflow', rows: 257, workspaceId: 'w' })
})

test('malformed fields, metadata scope, duplicates and namespace conflicts refuse whole workspace without identifiers', async () => {
  for (const invalid of [row({ agentId: null, fieldsValid: false }), row({ agentId: 'SECRET'.repeat(50) }), row({ scopeValid: false }), row(), row({ agentId: 'b', namespace: 'foreign' })]) {
    const f = fixture([row(), invalid, row({ workspaceId: 'other', agentId: 'ok', pid: 456 })]); await f.run()
    assert.deepEqual(f.probes, [456]); assert.equal(f.writes.length, 1)
    assert.equal(JSON.stringify(f.logs).includes('SECRET'), false)
  }
})

test('write failure rolls back/releases its client and does not prevent another workspace', async () => {
  const f = fixture([row(), row({ workspaceId: 'other', agentId: 'b', pid: 456 })])
  f.hook((sql, values) => { if (sql === PORTFOLIO_OBSERVATION_WRITE_SQL && String(values![0]).includes('"workspaceId":"w"')) throw new Error('sensitive failure') })
  await f.run()
  assert.deepEqual(f.probes, [123, 456]); assert.equal(f.writes.length, 1)
  assert.ok(f.calls.some(c => c.client === 2 && c.sql === 'ROLLBACK'))
  assert.equal(f.counts().released, 3)
  assert.equal(JSON.stringify(f.logs).includes('sensitive'), false)
})

test('close after target await or during probe stops new writes and releases ownership', async () => {
  const readClose = fixture(); readClose.hook(sql => { if (sql === OBSERVATION_TARGET_SQL) readClose.close() }); await readClose.run()
  assert.equal(readClose.probes.length, 0); assert.equal(readClose.counts().released, 1)
  const probeClose = fixture(); probeClose.ports.probe = () => { probeClose.close() }; await probeClose.run()
  assert.equal(probeClose.writes.length, 0); assert.equal(probeClose.counts().connected, 1)
})

test('five-second cooperative budget stops between probes with no partial workspace write', async () => {
  const f = fixture([row(), row({ agentId: 'b', pid: 456 })]); f.ports.probe = pid => { f.probes.push(pid); f.advance(5000) }; await f.run()
  assert.deepEqual(f.probes, [123]); assert.equal(f.writes.length, 0)
  assert.equal(f.logs.at(-1)?.fields.reason, 'budget')
})
