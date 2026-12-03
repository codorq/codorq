process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService, type AgentInstanceRecord } from '../src/core/service.js'
import { computeAttention } from '../src/core/attention.js'
import { expireAllStaleAgentsSqlite, expireAllStaleAgentsPostgres, type AgentLivenessReaperDeps } from '../src/core/agent-liveness-reaper.js'
import { agentEndState } from '../src/core/agent-end-state.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { testFixtureRoot } from './support/fixture-paths.js'
import { namespacedPaneId } from './support/pane-ids.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'

const semanticDisabled = { enabled: false, provider: 'local-hash' as const, model: 'local-hash-v1', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000 }

for (const engine of ['sqlite', 'postgres'] as const) {
  async function fixture() {
    const db = await createTestMemoryDb({ dbEngine: engine })
    const provider = providerProcessFixture()
    const service = new MemoryService(db, { redactSensitive: false, policy: 'default', sensitivity: 'private', semantic: semanticDisabled, namespace: 'work', dataDir: testFixtureRoot(), backgroundTimersDisabled: true,
      startupSweepsDisabled: true, schedulerDisabled: true, processLister: provider.processLister, processStartTimeReader: provider.processStartTimeReader,
      tmuxRunner: (args) => provider.evidence(args) ?? { status: 0, stdout: '', stderr: '' } })
    await service.init()
    await service.upsertWorkspaceAsync({ id: 'exit-ws', title: 'Exit fixture', paths: [testFixtureRoot()] })
    await service.upsertTaskListAsync({ id: 'work::workspace-exit-ws', title: 'Exit work' })
    const exec = async (sql: string, params: unknown[] = []) => {
      if (engine === 'sqlite') return db.raw().prepare(sql).run(...params)
      let i = 0
      return db.getAdapter().requirePostgres().query(sql.replace(/\?/g, () => `$${++i}`), params)
    }
    const read = async (sql: string, params: unknown[] = []) => {
      if (engine === 'sqlite') return db.raw().prepare(sql).all(...params) as Record<string, unknown>[]
      let i = 0
      return (await db.getAdapter().requirePostgres().query(sql.replace(/\?/g, () => `$${++i}`), params)).rows
    }
    const register = async (sessionId: string, priorAgentId?: string) => {
      await service.upsertSessionAsync({ id: sessionId, agent: 'claude' })
      const agent = await service.registerAgentInstance({ workspaceId: 'exit-ws', family: 'claude', roles: ['dev'], sessionId, metadata: priorAgentId ? { warmStartFrom: priorAgentId } : undefined })
      provider.declare({ id: namespacedPaneId(566), window: 0, index: 0, session: 'tns-owned-exit-fixture', family: 'claude' })
      await service.startRuntimeSessionAsync({ workspaceId: 'exit-ws', agentId: agent.id, sessionId,
        tmuxSessionName: 'tns-owned-exit-fixture', primaryPaneId: namespacedPaneId(566) })
      await service.createTerminalBinding({ workspaceId: 'exit-ws', agentId: agent.id, sessionId,
        tmuxSessionName: 'tns-owned-exit-fixture', tmuxPaneId: namespacedPaneId(566), tmuxPaneIndex: 0, tmuxWindowIndex: 0 })
      return agent
    }
    const seedTask = async (agentId: string, status = 'in_progress') => {
      const task = await service.createTaskAsync({ listId: 'work::workspace-exit-ws', title: 'Outstanding claimed work', status: 'ready',
        metadata: { workspaceId: 'exit-ws', requiredRoles: ['dev'], acceptanceCriteria: ['retained'], testPlan: ['recover'], assignedAgentId: agentId } })
      await exec('UPDATE tasks SET status = ? WHERE id = ?', [status, task.id])
      return task
    }
    return { db, service, exec, read, register, seedTask }
  }

  test(`${engine}: explicit exit survives late heartbeat, reaper, duplicate end and reopen; binding stays released`, async () => {
    const f = await fixture()
    try {
      const agent = await f.register('exit-old')
      assert.equal(await f.service.unregisterAgentInstanceAsync(agent.id, 'exit', undefined, 'explicit', 'exit-old'), true)
      await f.service.touchLivenessAsync('exit-old')
      assert.equal((await f.service.getAgentInstanceByIdAsync(agent.id))?.status, 'expired', 'late heartbeat cannot reopen a closed lifetime')
      await f.service.expireAllStaleAgents()
      await f.service.markAgentTransportDeadAsync('exit-old')
      assert.equal(await f.service.unregisterAgentInstanceAsync(agent.id, 'process-lost', undefined, 'explicit', 'exit-old'), true)
      const closed = await f.service.getAgentInstanceByIdAsync(agent.id)
      assert.equal(closed?.status, 'expired')
      assert.equal(closed?.exitReason, 'exit')
      assert.equal(closed?.endState, 'closed')
      assert.equal((await f.read('SELECT status FROM sessions WHERE id = ?', ['exit-old']))[0].status, 'detached')
      const bindings = await f.read('SELECT status FROM terminal_bindings WHERE agent_id = ?', [agent.id])
      assert.ok(bindings.length > 0, 'exercise an actual binding')
      assert.ok(bindings.every(row => row.status === 'replaced'))
      assert.equal((await computeAttention({ service: f.service }, { namespace: 'work', workspaceId: 'exit-ws' })).counts.byCategory.transport_dead, 0)
      // Read persisted state with a new service, as a runtime restart would.
      const restarted = new MemoryService(f.db, { redactSensitive: false, policy: 'default', sensitivity: 'private', semantic: semanticDisabled, namespace: 'work', schedulerDisabled: true })
      assert.equal((await restarted.getAgentInstanceByIdAsync(agent.id))?.exitReason, 'exit')
      const resumed = await f.register('exit-new', agent.id)
      assert.equal(resumed.id, agent.id)
      assert.equal(resumed.operatorLabel, agent.operatorLabel)
      assert.equal(resumed.exitReason, undefined)
      assert.equal(await f.service.unregisterAgentInstanceAsync(agent.id, 'exit', undefined, 'explicit', 'exit-old'), false)
      assert.equal((await f.service.getAgentInstanceByIdAsync(agent.id))?.status, 'active')
    } finally { await f.db.close() }
  })

  test(`${engine}: unexpected loss and unknown history need health attention only with real work; no intent migration`, async () => {
    const f = await fixture()
    try {
      const agent = await f.register('lost-session')
      const task = await f.seedTask(agent.id, 'tested')
      await f.service.markAgentTransportDeadAsync('lost-session')
      const unknown = await f.service.getAgentInstanceByIdAsync(agent.id)
      assert.equal(unknown?.exitReason, 'unknown')
      assert.equal(unknown?.sessionId, 'lost-session', 'keep provenance for a delayed genuine hook')
      assert.equal((await computeAttention({ service: f.service }, { namespace: 'work', workspaceId: 'exit-ws' })).counts.byCategory.transport_dead, 0)
      await f.exec('UPDATE tasks SET status = ? WHERE id = ?', ['review_in_progress', task.id])
      let attention = await computeAttention({ service: f.service }, { namespace: 'work', workspaceId: 'exit-ws' })
      assert.equal(attention.counts.byCategory.transport_dead, 1)
      assert.match(attention.signals.find(s => s.category === 'transport_dead')!.reason, /end reason unknown/)
      await f.exec('UPDATE tasks SET status = ? WHERE id = ?', ['tested', task.id])
      await f.service.updateAgentInstanceAsync({ agentId: agent.id, metadata: { taskId: task.id } })
      attention = await computeAttention({ service: f.service }, { namespace: 'work', workspaceId: 'exit-ws' })
      assert.equal(attention.counts.byCategory.transport_dead, 0, 'stale agent task metadata cannot invent work')
      await f.exec('UPDATE agent_instances SET exit_reason = NULL WHERE id = ?', [agent.id])
      assert.equal((await f.service.listRegisteredAgentsAsync('exit-ws'))[0].endState, 'unknown')
      await f.service.touchLivenessAsync('lost-session')
      assert.equal((await f.service.getAgentInstanceByIdAsync(agent.id))?.status, 'transport_dead', 'unknown terminal lifetime does not revive on heartbeat')
      assert.equal(await f.service.unregisterAgentInstanceAsync(agent.id, 'operator'), true)
      assert.equal((await f.service.getAgentInstanceByIdAsync(agent.id))?.endState, 'closed')
    } finally { await f.db.close() }
  })

  test(`${engine}: an intentional exit routes outstanding claimed work without a connection-lost alarm`, async () => {
    const f = await fixture()
    try {
      const agent = await f.register('exit-work')
      const task = await f.seedTask(agent.id)
      await f.service.unregisterAgentInstanceAsync(agent.id, 'exit')
      const retained = await f.service.getTaskByIdAsync(task.id)
      assert.ok(retained)
      assert.notEqual(retained.metadata?.assignedAgentId, agent.id)
      assert.equal(retained.status, 'ready')
      assert.equal(retained.metadata?.assignmentRecoveredFrom, agent.id)
      assert.equal((await computeAttention({ service: f.service }, { namespace: 'work', workspaceId: 'exit-ws' })).counts.byCategory.transport_dead, 0)
      assert.equal((await f.service.listActiveAgentInstancesAsync('exit-ws')).length, 0, 'closed agents are not wake candidates')
    } finally { await f.db.close() }
  })

  test(`${engine}: rebind between close snapshot and write leaves the new agent, binding and assignment intact`, async () => {
    const f = await fixture()
    try {
      const agent = await f.register('race-old')
      const task = await f.seedTask(agent.id)
      await f.service.upsertSessionAsync({ id: 'race-new', agent: 'claude' })
      const original = f.service.getAgentInstanceByIdAsync.bind(f.service)
      let injected = false
      f.service.getAgentInstanceByIdAsync = async id => {
        const snapshot = await original(id)
        if (!injected && id === agent.id) {
          injected = true
          await f.exec('UPDATE agent_instances SET session_id = ? WHERE id = ?', ['race-new', id])
          await f.exec('UPDATE terminal_bindings SET session_id = ? WHERE agent_id = ?', ['race-new', id])
        }
        return snapshot
      }
      // SQLite sync path reads directly; inject at its own snapshot instead.
      if (engine === 'sqlite') {
        const syncService = f.service as unknown as { getAgentInstanceById(id: string): AgentInstanceRecord | null }
        const sync = syncService.getAgentInstanceById.bind(f.service)
        syncService.getAgentInstanceById = id => {
          const snapshot = sync(id)
          if (!injected && id === agent.id) {
            injected = true
            f.db.raw().prepare('UPDATE agent_instances SET session_id = ? WHERE id = ?').run('race-new', id)
            f.db.raw().prepare('UPDATE terminal_bindings SET session_id = ? WHERE agent_id = ?').run('race-new', id)
          }
          return snapshot
        }
      }
      assert.equal(await f.service.unregisterAgentInstanceAsync(agent.id, 'exit', undefined, 'explicit', 'race-old'), false)
      assert.equal((await original(agent.id))?.status, 'active')
      assert.equal((await f.service.getTaskByIdAsync(task.id))?.metadata?.assignedAgentId, agent.id)
      assert.ok((await f.read('SELECT status FROM terminal_bindings WHERE agent_id = ?', [agent.id])).every(row => row.status === 'live'))
    } finally { await f.db.close() }
  })

  test(`${engine}: an exit committed after a reaper snapshot retains its explicit reason`, async () => {
    const f = await fixture()
    try {
      const agent = await f.register('reaper-exit-race')
      const deps: AgentLivenessReaperDeps = Object.create((f.service as unknown as { agentLivenessReaperDeps(): AgentLivenessReaperDeps }).agentLivenessReaperDeps())
      deps.getPanePresence = () => ({ coordinateKeys: new Set(), sessionNames: new Set(['tns-owned-exit-fixture']), paneIds: new Set() })
      let injected = false
      if (engine === 'sqlite') {
        const raw = f.db.raw()
        Object.defineProperty(deps, 'db', { value: { prepare(sql: string) {
          const statement = raw.prepare(sql)
          if (sql.includes('UPDATE agent_instances') && sql.includes('WHERE id IN')) return {
            run(...args: unknown[]) {
              injected = true
              raw.prepare("UPDATE agent_instances SET status = 'expired', exit_reason = 'exit' WHERE id = ?").run(agent.id)
              return statement.run(...args)
            }
          }
          return statement
        } } })
        expireAllStaleAgentsSqlite(deps)
      } else {
        const pool = f.db.getAdapter().requirePostgres()
        const proxy = pool as unknown as { query(sql: string, args?: unknown[]): Promise<any> }
        const query = proxy.query.bind(pool)
        proxy.query = async (sql, args) => {
          if (!injected && sql.includes('UPDATE agent_instances') && sql.includes('WHERE id = ANY')) {
            injected = true
            await query("UPDATE agent_instances SET status = 'expired', exit_reason = 'exit' WHERE id = $1", [agent.id])
          }
          return query(sql, args)
        }
        try { await expireAllStaleAgentsPostgres(deps, pool) } finally { proxy.query = query }
      }
      assert.ok(injected, 'test must cross the reaper snapshot/write window')
      assert.equal((await f.service.getAgentInstanceByIdAsync(agent.id))?.exitReason, 'exit')
    } finally { await f.db.close() }
  })

  test(`${engine}: process-lost cleanup cannot overwrite explicit operator closure`, async () => {
    const f = await fixture()
    try {
      const agent = await f.register('operator-close')
      await f.service.unregisterAgentInstanceAsync(agent.id, 'operator')
      await f.service.unregisterAgentInstanceAsync(agent.id, 'process-lost')
      await f.service.touchLivenessAsync('operator-close')
      assert.equal((await f.service.getAgentInstanceByIdAsync(agent.id))?.exitReason, 'operator')
    } finally { await f.db.close() }
  })
}

test('end states preserve historical uncertainty and distinguish explicit closure from reachability', () => {
  for (const reason of ['exit', 'operator', 'rotate']) assert.equal(agentEndState({ status: 'expired', exitReason: reason }), 'closed')
  for (const reason of [undefined, null, 'unknown']) assert.equal(agentEndState({ status: 'transport_dead', exitReason: reason }), 'unknown')
  assert.equal(agentEndState({ status: 'expired', exitReason: 'process-lost' }), 'lost')
  assert.equal(agentEndState({ status: 'active', exitReason: 'exit' }), 'open')
})
