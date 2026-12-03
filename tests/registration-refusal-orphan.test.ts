// Task 2c9cc3cd: agent registration writes an active identity row before the runtime session start
// proves the caller's pane, family and process. A refused start used to leave that row active with
// no live session ("nothing was rebound" while a new identity stayed behind). Only a row the
// refused registration itself created is retired; a reclaimed identity is left exactly as found.
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import type { AgentInstanceRecord } from '../src/core/agents-service.js'
import { startSessionOrRetireFreshRegistration } from '../src/core/registration-refusal.js'
import { agentEndState } from '../src/core/agent-end-state.js'
import { IDENTITY_PANE_FORMAT } from '../src/terminal/tmux-orchestrator.js'
import { createSequentialPostgresTestFixture, createTestMemoryDb } from './support/memory-db.js'
import { testFixtureRoot } from './support/fixture-paths.js'

type Db = Awaited<ReturnType<typeof createTestMemoryDb>>

const PANE = { tmuxSessionName: 'tns-register-refusal', tmuxWindowIndex: 1, tmuxPaneIndex: 5 }
const PANE_ID = '%900605'
const PANE_PID = 900610
const PROVIDER_PID = process.pid
const REFUSAL = /Provider family\/session process provenance does not match the pane; nothing was rebound/

function fixtureTmuxRunner(args: readonly string[]) {
  if (args[0] === 'list-panes' && args.includes(IDENTITY_PANE_FORMAT)) {
    return { status: 0, stdout: `${PANE_ID}|1|5|${PANE_PID}|0|${PANE.tmuxSessionName}\n`, stderr: '' }
  }
  if (args[0] === 'list-panes') {
    return { status: 0, stdout: `${PANE_ID}\t${PANE.tmuxSessionName}\t1\t5\tpane\t/tmp/ws\tclaude\t${PANE_PID}\t0\n`, stderr: '' }
  }
  if (args[0] === 'display-message' && args.includes('#{pane_pid}')) return { status: 0, stdout: `${PANE_PID}\n`, stderr: '' }
  if (args[0] === 'display-message' && args.includes('#{socket_path}')) return { status: 0, stdout: '/tmp/codorq-register-refusal.sock\n', stderr: '' }
  if (args[0] === 'list-sessions') return { status: 0, stdout: `${Math.floor(Date.now() / 1000) - 60}\n`, stderr: '' }
  return { status: 0, stdout: '', stderr: '' }
}

const withPostgresFixture = createSequentialPostgresTestFixture()

// `provider.command` is the pane process argv; tests change it to model a different process.
type Ctx = { db: Db; service: MemoryService; provider: { command: string }; ws: string; otherProcessService: () => MemoryService }

async function withService(t: TestContext, engine: 'sqlite' | 'postgres', fn: (ctx: Ctx) => Promise<void>) {
  const run = async (db: Db) => {
    const provider = { command: 'claude' }
    const services: MemoryService[] = []
    // A second service over the same database has its own in-process lock map, as a separate
    // runtime process would; on Postgres only the shared advisory lock serializes the two.
    const newService = () => {
      const created = new MemoryService(db, {
        namespace: 'work',
        dataDir: testFixtureRoot(),
        schedulerDisabled: true,
        tmuxRunner: fixtureTmuxRunner,
        processLister: () => [
          { pid: PROVIDER_PID, ppid: PANE_PID, command: provider.command },
          { pid: PANE_PID, ppid: 1, command: 'zsh' }
        ],
        processStartTimeReader: () => new Date(1792010000000).toISOString()
      } as any)
      services.push(created)
      return created
    }
    const service = newService()
    const ws = `ws-register-refusal-${engine}`
    await service.upsertWorkspaceAsync({ id: ws, title: 'Registration refusal', paths: [`/tmp/${ws}`] })
    try {
      await fn({ db, service, provider, ws, otherProcessService: newService })
    } finally {
      for (const each of services) await each.close()
    }
  }
  if (engine === 'sqlite') {
    const db = await createTestMemoryDb()
    try { await run(db) } finally { await db.close() }
    return
  }
  try {
    await withPostgresFixture((db) => run(db))
  } catch (error) {
    const errors = error instanceof AggregateError ? error.errors : [error]
    if (errors.every((entry: any) => ['ECONNREFUSED', 'ENOTFOUND', '3D000'].includes(entry?.code))) return t.skip('requires reachable localhost:5432 PostgreSQL with a codorq-test database')
    throw error
  }
}

function registerInPane(service: MemoryService, ws: string, sessionId: string, outcome: { created: boolean }) {
  return service.registerAgentInstance({ workspaceId: ws, family: 'claude', roles: ['dev'], sessionId, primaryPaneId: PANE_ID, ...PANE }, { outcome })
}

function startInPane(service: MemoryService, ws: string, agentId: string, sessionId: string) {
  return service.startRuntimeSessionAsync({
    workspaceId: ws, agentId, sessionId, nativeSessionId: sessionId,
    primaryPaneId: PANE_ID, tmuxSessionName: PANE.tmuxSessionName, primaryWindowIndex: PANE.tmuxWindowIndex
  })
}

async function activeAgentIds(db: Db, ws: string): Promise<string[]> {
  const adapter = db.getAdapter()
  if (adapter.engine === 'sqlite') {
    return (adapter.requireSqlite().prepare(`SELECT id FROM agent_instances WHERE workspace_id = ? AND status = 'active'`).all(ws) as Array<{ id: string }>).map((row) => row.id)
  }
  return (await adapter.requirePostgres().query<{ id: string }>(`SELECT id FROM agent_instances WHERE workspace_id = $1 AND status = 'active'`, [ws])).rows.map((row) => row.id)
}

for (const engine of ['sqlite', 'postgres'] as const) {
  test(`${engine}: baseline - a raw refused start leaves the newly registered row active`, (t) => withService(t, engine, async ({ service, provider, ws }) => {
    provider.command = 'claude --resume 11111111-0000-4000-8000-000000000001'
    const outcome = { created: false }
    const agent = await registerInPane(service, ws, 'fresh-hook-session', outcome)
    assert.equal(outcome.created, true, 'this registration inserted the row')
    await assert.rejects(startInPane(service, ws, agent.id, 'fresh-hook-session'), REFUSAL)
    const after = await service.getAgentInstanceByIdAsync(agent.id)
    assert.equal(after?.status, 'active', 'the unguarded order is the defect: an active identity with no live session')
    assert.equal((await service.getRuntimeSessionByIdAsync('fresh-hook-session'))?.pid ?? null, null, 'no process was ever bound')
  }))

  test(`${engine}: a refused start retires only the identity this registration created`, (t) => withService(t, engine, async ({ db, service, provider, ws }) => {
    provider.command = 'claude --resume 11111111-0000-4000-8000-000000000001'
    const outcome = { created: false }
    const agent = await registerInPane(service, ws, 'fresh-hook-session', outcome)
    await assert.rejects(
      startSessionOrRetireFreshRegistration(service, agent, outcome, () => startInPane(service, ws, agent.id, 'fresh-hook-session')),
      REFUSAL, 'the original refusal reaches the caller unchanged')
    const after = await service.getAgentInstanceByIdAsync(agent.id)
    assert.equal(after?.status, 'expired')
    assert.equal(after?.exitReason, 'registration-refused')
    assert.equal(agentEndState(after!), 'closed', 'a refused registration is a closed decision, not a lost agent to recover')
    assert.deepEqual(await activeAgentIds(db, ws), [], 'no new active orphan')
    const session = await service.getRuntimeSessionByIdAsync('fresh-hook-session', agent.id)
    assert.notEqual(session?.status, 'active', 'the registration session no longer reads as live')

    // The same caller retrying with verified provenance reclaims the same id rather than minting another.
    provider.command = 'claude --resume fresh-hook-session'
    const retry = { created: false }
    const again = await registerInPane(service, ws, 'fresh-hook-session', retry)
    assert.equal(retry.created, false)
    assert.equal(again.id, agent.id)
    await startSessionOrRetireFreshRegistration(service, again, retry, () => startInPane(service, ws, again.id, 'fresh-hook-session'))
    assert.equal((await service.getAgentInstanceByIdAsync(agent.id))?.status, 'active')
  }))

  test(`${engine}: a verified start keeps the fresh identity`, (t) => withService(t, engine, async ({ service, provider, ws }) => {
    provider.command = 'claude --resume good-session'
    const outcome = { created: false }
    const agent = await registerInPane(service, ws, 'good-session', outcome)
    assert.equal(outcome.created, true)
    await startSessionOrRetireFreshRegistration(service, agent, outcome, () => startInPane(service, ws, agent.id, 'good-session'))
    const after = await service.getAgentInstanceByIdAsync(agent.id)
    assert.equal(after?.status, 'active')
    assert.equal(after?.exitReason ?? null, null)
    assert.equal((await service.getRuntimeSessionByIdAsync('good-session'))?.pid, PROVIDER_PID)
  }))

  test(`${engine}: a refused start leaves a reclaimed identity, its roles, binding and tasks unchanged`, (t) => withService(t, engine, async ({ service, provider, ws }) => {
    provider.command = 'claude --resume existing-session'
    const first = { created: false }
    const agent = await registerInPane(service, ws, 'existing-session', first)
    await startInPane(service, ws, agent.id, 'existing-session')
    const task = await service.createTaskAsync({
      listId: `work::workspace-${ws}`, title: 'Owned work', status: 'ready',
      metadata: { workspaceId: ws, assignedAgentId: agent.id, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    const before = await service.getAgentInstanceByIdAsync(agent.id)
    const sessionBefore = await service.getRuntimeSessionByIdAsync('existing-session')
    const bindingBefore = await service.getTerminalBinding(agent.id, ws)

    // A different family now owns the pane process: the same session id reclaims the row, then the start refuses.
    provider.command = 'codex'
    const reclaim = { created: false }
    const again = await service.registerAgentInstance({ workspaceId: ws, family: 'claude', roles: ['dev'], sessionId: 'existing-session' }, { outcome: reclaim })
    assert.equal(reclaim.created, false, 'the session id reclaimed the existing identity')
    assert.equal(again.id, agent.id)
    await assert.rejects(
      startSessionOrRetireFreshRegistration(service, again, reclaim, () => startInPane(service, ws, again.id, 'existing-session')),
      REFUSAL)
    const after = await service.getAgentInstanceByIdAsync(agent.id)
    assert.equal(after?.status, 'active')
    assert.deepEqual(after?.roles, before?.roles)
    assert.equal(after?.sessionId, before?.sessionId)
    assert.equal((await service.getRuntimeSessionByIdAsync('existing-session'))?.pid, sessionBefore?.pid)
    assert.equal((await service.getTerminalBinding(agent.id, ws))?.tmuxPaneId, bindingBefore?.tmuxPaneId)
    assert.equal((await service.getTaskByIdAsync(task.id))?.metadata?.assignedAgentId, agent.id)
  }))

  test(`${engine}: a row another writer changed after the refusal is left as found`, (t) => withService(t, engine, async ({ db, service, provider, ws }) => {
    provider.command = 'claude --resume 11111111-0000-4000-8000-000000000001'
    const outcome = { created: false }
    const agent = await registerInPane(service, ws, 'raced-session', outcome)
    const adapter = db.getAdapter()
    // A concurrent registration moved the row to another session between the refusal and the retirement.
    const moveRow = async () => {
      if (adapter.engine === 'sqlite') {
        adapter.requireSqlite().prepare('UPDATE agent_instances SET session_id = ? WHERE id = ?').run('winner-session', agent.id)
      } else {
        await adapter.requirePostgres().query('UPDATE agent_instances SET session_id = $1 WHERE id = $2', ['winner-session', agent.id])
      }
    }
    await assert.rejects(startSessionOrRetireFreshRegistration(service, agent, outcome, async () => {
      await startInPane(service, ws, agent.id, 'raced-session').catch(async (error) => { await moveRow(); throw error })
    }), REFUSAL)
    const after = await service.getAgentInstanceByIdAsync(agent.id)
    assert.equal(after?.status, 'active', 'the guarded retirement does not overwrite the concurrent winner')
    assert.equal(after?.sessionId, 'winner-session')
  }))

  test(`${engine}: a fresh row whose session bound a live process before the refusal is not retired`, (t) => withService(t, engine, async ({ service, provider, ws }) => {
    provider.command = 'claude --resume bound-session'
    const outcome = { created: false }
    const agent = await registerInPane(service, ws, 'bound-session', outcome)
    await assert.rejects(startSessionOrRetireFreshRegistration(service, agent, outcome, async () => {
      await startInPane(service, ws, agent.id, 'bound-session')
      throw new Error('late follow-up refusal')
    }), /late follow-up refusal/)
    assert.equal((await service.getAgentInstanceByIdAsync(agent.id))?.status, 'active')
    assert.equal((await service.getRuntimeSessionByIdAsync('bound-session'))?.pid, PROVIDER_PID)
  }))

  test(`${engine}: a same-session re-registration in the same clock tick after the refusal is not retired`, (t) => withService(t, engine, async ({ db, service, provider, ws }) => {
    provider.command = 'claude --resume 11111111-0000-4000-8000-000000000001'
    const outcome = { created: false }
    const agent = await registerInPane(service, ws, 'reclaimed-session', outcome)
    const task = await service.createTaskAsync({
      listId: `work::workspace-${ws}`, title: 'Claimant work', status: 'ready',
      metadata: { workspaceId: ws, assignedAgentId: agent.id, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    const adapter = db.getAdapter()
    // The same tick: the claimant's registered_at equals the original's, so only the
    // registration generation can tell the two registrations apart.
    const pinRegisteredAt = async () => {
      if (adapter.engine === 'sqlite') {
        adapter.requireSqlite().prepare('UPDATE agent_instances SET registered_at = ? WHERE id = ?').run(agent.registeredAt, agent.id)
      } else {
        await adapter.requirePostgres().query('UPDATE agent_instances SET registered_at = $1 WHERE id = $2', [agent.registeredAt, agent.id])
      }
    }
    let winner: Awaited<ReturnType<typeof registerInPane>> | undefined
    await assert.rejects(startSessionOrRetireFreshRegistration(service, agent, outcome, async () => {
      await startInPane(service, ws, agent.id, 'reclaimed-session').catch(async (error) => {
        // Before any process is bound, the same session registers again and reclaims this row.
        winner = await registerInPane(service, ws, 'reclaimed-session', { created: false })
        await pinRegisteredAt()
        throw error
      })
    }), REFUSAL)
    assert.equal(winner?.id, agent.id, 'the re-registration reclaimed the same row')
    const after = await service.getAgentInstanceByIdAsync(agent.id)
    assert.equal(after?.registeredAt, agent.registeredAt, 'the clock does not distinguish the two registrations')
    assert.notEqual(winner?.metadata?.registrationGeneration, agent.metadata?.registrationGeneration)
    assert.equal(after?.status, 'active', 'the losing refusal leaves the re-registered identity alone')
    assert.equal(after?.exitReason ?? null, null)
    assert.equal(after?.sessionId, 'reclaimed-session')
    assert.deepEqual(after?.roles, winner?.roles)
    const sessionRow = adapter.engine === 'sqlite'
      ? adapter.requireSqlite().prepare('SELECT agent_id AS agentId, status FROM sessions WHERE id = ?').get('reclaimed-session')
      : (await adapter.requirePostgres().query('SELECT agent_id AS "agentId", status FROM sessions WHERE id = $1', ['reclaimed-session'])).rows[0]
    assert.deepEqual(sessionRow, { agentId: agent.id, status: 'active' }, 'its session is not detached')
    assert.equal((await service.getTerminalBinding(agent.id, ws))?.tmuxPaneId, PANE_ID, 'its binding is not released')
    assert.equal((await service.getTaskByIdAsync(task.id))?.metadata?.assignedAgentId, agent.id, 'its tasks are not recovered')
  }))

  test(`${engine}: a caller cannot supply the registration generation`, (t) => withService(t, engine, async ({ service, provider, ws }) => {
    provider.command = 'claude --resume forged-session'
    const agent = await service.registerAgentInstance({ workspaceId: ws, family: 'claude', roles: ['dev'], sessionId: 'forged-session', primaryPaneId: PANE_ID, ...PANE, metadata: { registrationGeneration: 'forged' } })
    assert.equal(typeof agent.metadata?.registrationGeneration, 'string')
    assert.notEqual(agent.metadata?.registrationGeneration, 'forged')
  }))

  test(`${engine}: a successful start that holds the registration lock when the refusal retires wins`, (t) => withService(t, engine, async ({ db, service, provider, ws, otherProcessService }) => {
    provider.command = 'claude --resume 11111111-0000-4000-8000-000000000001'
    const outcome = { created: false }
    const agent = await registerInPane(service, ws, 'winner-session', outcome)
    const task = await service.createTaskAsync({
      listId: `work::workspace-${ws}`, title: 'Winner work', status: 'ready',
      metadata: { workspaceId: ws, assignedAgentId: agent.id, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    const winnerService = engine === 'postgres' ? otherProcessService() : service
    let winner: Promise<unknown> | undefined
    await assert.rejects(startSessionOrRetireFreshRegistration(service, agent, outcome, async () => {
      await startInPane(service, ws, agent.id, 'winner-session').catch(async (error) => {
        // The provider now matches: a concurrent start takes the registration lock and binds its
        // process while this refusal is on its way to retirement.
        provider.command = 'claude --resume winner-session'
        winner = startInPane(winnerService, ws, agent.id, 'winner-session')
        if (engine === 'postgres') await waitForGrantedAdvisoryLock(db)
        throw error
      })
    }), REFUSAL)
    await winner
    const after = await service.getAgentInstanceByIdAsync(agent.id)
    assert.equal(after?.status, 'active', 'the winner keeps its identity')
    assert.equal(after?.exitReason ?? null, null)
    const session = await service.getRuntimeSessionByIdAsync('winner-session')
    assert.equal(session?.pid, PROVIDER_PID)
    assert.equal(session?.status, 'active')
    assert.equal((await service.getTerminalBinding(agent.id, ws))?.tmuxPaneId, PANE_ID, 'its binding is not released')
    assert.equal((await service.getTaskByIdAsync(task.id))?.metadata?.assignedAgentId, agent.id, 'its tasks are not recovered')
  }))
}

// Waits until another connection holds an advisory lock, so the refusal's retirement queues behind it.
async function waitForGrantedAdvisoryLock(db: Db) {
  const pool = db.getAdapter().requirePostgres()
  for (let attempt = 0; attempt < 200; attempt++) {
    const held = await pool.query(`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`)
    if (held.rowCount) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('the concurrent start never took the registration lock')
}

test('a failing retirement neither replaces the original refusal nor claims cleanup', async (t) => {
  const refusal = new Error('start refusal sentinel')
  const retirementFailure = new Error('retirement failure sentinel')
  const service = { retireRefusedFreshRegistrationAsync: async () => { throw retirementFailure } } as unknown as MemoryService
  const logged: string[] = []
  t.mock.method(console, 'error', (line: string) => { logged.push(line) })
  const agent = { id: 'claude-ws-sentinel-1', workspaceId: 'ws-sentinel', sessionId: 'sentinel-session' } as AgentInstanceRecord
  const outcome = await startSessionOrRetireFreshRegistration(service, agent, { created: true }, async () => { throw refusal })
    .then(() => null, (error) => error)
  assert.equal(outcome, refusal, 'the exact original refusal object reaches the caller')
  assert.deepEqual(logged, [`[agent-register] session start refused; retiring the identity ${agent.id} this registration created was not confirmed: retirement failure sentinel`])
})
