import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import {
  boundSessionProcessIsProvenDead,
  expireBoundDeadAgentsSqlite,
  expireStaleAgentsSqlite,
  BOUND_SESSION_PROCESS_DEAD_EXIT_REASON
} from '../src/core/agent-liveness-reaper.js'
import {
  recoverTasksFromStaleAssignmentsPostgres,
  recoverTasksFromStaleAssignmentsSqlite
} from '../src/core/assignment-recovery-store.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'
import { defaultTmuxRunner } from '../src/terminal/tmux-orchestrator.js'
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

type TmuxResult = { status: number | null; stdout: string; stderr: string; error?: NodeJS.ErrnoException }
type TmuxRunner = (args: ReadonlyArray<string>) => TmuxResult

// No process can hold this: it is above the OS pid ceiling, so process.kill always reports ESRCH.
const DEAD_PID = 2_147_483_646

// The pane outlived the agent CLI and now runs whatever the operator started in it. A
// non-shell command is exactly what a pane-occupancy check misreads as a live agent.
function occupiedPaneRunner(command: string): TmuxRunner {
  return (args) => {
    if (args[0] === 'display-message') {
      if (args.includes('#{pane_current_command}')) return { status: 0, stdout: command, stderr: '' }
      return { status: 0, stdout: '0', stderr: '' }
    }
    return { status: 0, stdout: '', stderr: '' }
  }
}

async function newService(opts: { tmuxRunner?: TmuxRunner; dataDir?: string } = {}) {
  const db = await createTestMemoryDb()
  const provider = providerProcessFixture([{ id: '%900001', session: 'tns-codorq-bx', family: 'claude', index: 1 }])
  const runner = opts.tmuxRunner ?? defaultTmuxRunner
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    ...opts,
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: (args) => provider.merge(args, runner(args) as { status: number; stdout: string; stderr: string })
  })
  return { db, service }
}

// Registration records the verified provider process; a dead or pid-less session is the
// same session after that process is gone, never a false fresh binding.
function recordProcessLoss(service: MemoryService, sessionId: string, pid: number | null) {
  if (pid === process.pid) return
  ;(service as any).getAdapter().requireSqlite().prepare('UPDATE sessions SET pid = ? WHERE id = ?').run(pid, sessionId)
}

// A freshly-registered, terminal-bound agent: heartbeat is current, so only the bounded
// process-evidence path can expire it inside one heartbeat interval.
async function boundAgent(service: MemoryService, wsId: string, sessionId: string, pid: number | null) {
  const agent = await service.registerAgentInstance({
    workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId
  })
  await service.startRuntimeSessionAsync({
    workspaceId: wsId,
    agentId: agent.id,
    sessionId,
    tmuxSessionName: 'tns-codorq',
    primaryPaneId: '%900001',
    ...(pid === null ? {} : { pid })
  })
  recordProcessLoss(service, sessionId, pid)
  await service.createTerminalBinding({
    workspaceId: wsId, agentId: agent.id, sessionId,
    tmuxSessionName: 'tns-codorq-bx', tmuxWindowIndex: 0, tmuxPaneIndex: 1
  })
  return agent
}

function writePresenceClaim(dataDir: string, claim: { agentId: string; sessionId: string | null; watchPid: number }) {
  mkdirSync(join(dataDir, 'channel-state'), { recursive: true })
  writeFileSync(
    join(dataDir, 'channel-state', 'claim.json'),
    JSON.stringify({
      agentId: claim.agentId,
      tmuxPane: '%900001',
      watchPid: claim.watchPid,
      ...(claim.sessionId ? { sessionId: claim.sessionId } : {})
    })
  )
}

const isActive = async (service: MemoryService, wsId: string, agentId: string) =>
  (await service.listActiveAgentInstancesAsync(wsId)).some((a) => a.id === agentId)

const exitReason = (db: any, agentId: string): string | null =>
  (db.raw().prepare(`SELECT exit_reason as reason FROM agent_instances WHERE id = ?`).get(agentId) as { reason: string | null }).reason

const sessionRow = (db: any, sessionId: string): { status: string; agentId: string | null } =>
  db.raw().prepare(`SELECT status, agent_id as agentId FROM sessions WHERE id = ?`).get(sessionId)

const bindingStatuses = (db: any, agentId: string): string[] =>
  (db.raw().prepare(`SELECT status FROM terminal_bindings WHERE agent_id = ?`).all(agentId) as Array<{ status: string }>)
    .map((row) => row.status)

test('a bound session whose process is gone expires on the next sweep, whatever occupies the pane', async () => {
  for (const command of ['vim', 'npm', 'sleep']) {
    const { db, service } = await newService({ tmuxRunner: occupiedPaneRunner(command) })
    try {
      const wsId = `ws-bx-dead-${command}`
      service.upsertWorkspace({ id: wsId, title: 'Bounded expiry', paths: [`/tmp/${wsId}`] })
      const agent = await boundAgent(service, wsId, 'sess-dead', DEAD_PID)
      assert.equal(await isActive(service, wsId, agent.id), true, 'agent starts active with a fresh heartbeat')

      await service.expireStaleAgents(wsId)

      assert.equal(
        await isActive(service, wsId, agent.id),
        false,
        `a pane running ${command} must not keep a dead bound session dispatchable`
      )
      assert.equal(exitReason(db, agent.id), BOUND_SESSION_PROCESS_DEAD_EXIT_REASON, 'expiry names the proven-dead process')
    } finally {
      await db.close()
    }
  }
})

test('a live bound session process is never expired early', async () => {
  const { db, service } = await newService({ tmuxRunner: occupiedPaneRunner('zsh') })
  try {
    const wsId = 'ws-bx-live'
    service.upsertWorkspace({ id: wsId, title: 'Live bound session', paths: ['/tmp/ws-bx-live'] })
    const agent = await boundAgent(service, wsId, 'sess-live', process.pid)

    await service.expireStaleAgents(wsId)

    assert.equal(await isActive(service, wsId, agent.id), true, 'a running session process keeps the identity')
  } finally {
    await db.close()
  }
})

test('a pid-less bound session expires when its own presence claim names a dead watch process', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-bx-'))
  const { db, service } = await newService({ tmuxRunner: occupiedPaneRunner('vim'), dataDir })
  try {
    const wsId = 'ws-bx-claim-dead'
    service.upsertWorkspace({ id: wsId, title: 'Dead watch pid', paths: ['/tmp/ws-bx-claim-dead'] })
    const agent = await boundAgent(service, wsId, 'sess-claim', null)
    writePresenceClaim(dataDir, { agentId: agent.id, sessionId: 'sess-claim', watchPid: DEAD_PID })

    await service.expireStaleAgents(wsId)

    assert.equal(await isActive(service, wsId, agent.id), false, 'a dead watch pid on this exact session is proof enough')
    assert.equal(exitReason(db, agent.id), BOUND_SESSION_PROCESS_DEAD_EXIT_REASON, 'expiry names the proven-dead process')
  } finally {
    await db.close()
  }
})

test('a pid-less bound session with a live presence claim stays active', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-bx-'))
  const { db, service } = await newService({ tmuxRunner: occupiedPaneRunner('vim'), dataDir })
  try {
    const wsId = 'ws-bx-claim-live'
    service.upsertWorkspace({ id: wsId, title: 'Live watch pid', paths: ['/tmp/ws-bx-claim-live'] })
    const agent = await boundAgent(service, wsId, 'sess-claim', null)
    writePresenceClaim(dataDir, { agentId: agent.id, sessionId: 'sess-claim', watchPid: process.pid })

    await service.expireStaleAgents(wsId)

    assert.equal(await isActive(service, wsId, agent.id), true, 'a live watch pid is live evidence')
  } finally {
    await db.close()
  }
})

test('a pid-less bound session with no readable evidence keeps the heartbeat TTL rule', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-bx-'))
  const { db, service } = await newService({ tmuxRunner: occupiedPaneRunner('vim'), dataDir })
  try {
    const wsId = 'ws-bx-no-evidence'
    service.upsertWorkspace({ id: wsId, title: 'No evidence', paths: ['/tmp/ws-bx-no-evidence'] })
    const agent = await boundAgent(service, wsId, 'sess-quiet', null)

    await service.expireStaleAgents(wsId)

    assert.equal(await isActive(service, wsId, agent.id), true, 'absent evidence must never read as a corpse')
  } finally {
    await db.close()
  }
})

test('a late liveness touch does not resurrect a bound-session-process-dead identity', async () => {
  const { db, service } = await newService({ tmuxRunner: occupiedPaneRunner('vim') })
  try {
    const wsId = 'ws-bx-late-touch'
    service.upsertWorkspace({ id: wsId, title: 'Late touch', paths: ['/tmp/ws-bx-late-touch'] })
    const agent = await boundAgent(service, wsId, 'sess-late', DEAD_PID)

    await service.expireStaleAgents(wsId)
    assert.equal(await isActive(service, wsId, agent.id), false, 'the dead bound session is expired first')
    assert.equal(sessionRow(db, 'sess-late').status, 'detached', 'the expiry detaches the session')
    assert.deepEqual(bindingStatuses(db, agent.id), ['transport_dead'], 'the expiry retires the pane binding')

    // The orphaned presence process and in-flight MCP calls keep touching the old session id.
    await service.touchLivenessAsync('sess-late')

    assert.equal(await isActive(service, wsId, agent.id), false, 'a heartbeat is not evidence that the process came back')
    assert.equal(exitReason(db, agent.id), BOUND_SESSION_PROCESS_DEAD_EXIT_REASON, 'the expiry reason survives the touch')
    // Reviving either of these behind an expired agent leaves live session and pane evidence that
    // occupancy and session resolution read as a running agent.
    const session = sessionRow(db, 'sess-late')
    assert.equal(session.status, 'detached', 'the touch must not reactivate the session row')
    assert.equal(session.agentId, null, 'the touch must not reattach the expired agent to the session')
    assert.deepEqual(bindingStatuses(db, agent.id), ['transport_dead'], 'the touch must not revive the pane binding')
  } finally {
    await db.close()
  }
})

test('a bounded-dead decision never expires a session the agent rebound to in the meantime', async () => {
  const { db, service } = await newService({ tmuxRunner: occupiedPaneRunner('vim') })
  try {
    const wsId = 'ws-bx-rebind'
    service.upsertWorkspace({ id: wsId, title: 'Rebind race', paths: ['/tmp/ws-bx-rebind'] })
    const agent = await boundAgent(service, wsId, 'sess-old', DEAD_PID)

    // The agent comes back on a fresh live session in the gap between reading the process
    // evidence and writing the expiry.
    await service.startRuntimeSessionAsync({
      workspaceId: wsId,
      agentId: agent.id,
      sessionId: 'sess-new',
      tmuxSessionName: 'tns-codorq',
      primaryPaneId: '%900001',
      pid: process.pid
    })

    const deps = (service as unknown as { agentLivenessReaperDeps(): Parameters<typeof expireBoundDeadAgentsSqlite>[0] })
      .agentLivenessReaperDeps()
    const expired = expireBoundDeadAgentsSqlite(
      deps,
      [{ id: agent.id, workspaceId: wsId, family: 'claude', sessionId: 'sess-old' }],
      new Date().toISOString()
    )

    assert.deepEqual(expired, [], 'a decision made about the old session must not apply to the new one')
    assert.equal(await isActive(service, wsId, agent.id), true, 'the rebound live session survives the stale decision')
  } finally {
    await db.close()
  }
})

test('a rebind after the expiry write still leaves the lead lock with the live agent', async () => {
  const { db, service } = await newService({ tmuxRunner: occupiedPaneRunner('vim') })
  try {
    const wsId = 'ws-bx-lead-race'
    service.upsertWorkspace({ id: wsId, title: 'Lead race', paths: ['/tmp/ws-bx-lead-race'] })
    const agent = await service.registerAgentInstance({
      workspaceId: wsId, family: 'claude', roles: ['dev', 'lead'], sessionId: 'sess-lead', claimLeadIfMissing: true
    })
    await service.startRuntimeSessionAsync({
      workspaceId: wsId, agentId: agent.id, sessionId: 'sess-lead',
      tmuxSessionName: 'tns-codorq', primaryPaneId: '%900001', pid: DEAD_PID
    })
    recordProcessLoss(service, 'sess-lead', DEAD_PID)
    await service.createTerminalBinding({
      workspaceId: wsId, agentId: agent.id, sessionId: 'sess-lead',
      tmuxSessionName: 'tns-codorq-bx', tmuxWindowIndex: 0, tmuxPaneIndex: 1
    })
    // Both halves of the lock matter. lead_agent_id alone is not enough of an assertion: a locked
    // lead keeps its id through the clearing write by design (nextLeadAgentId = item.id), and only
    // lead_state moves. Downgrading a live lead to 'stale_locked' is the damage this guard prevents.
    const leadLock = () =>
      (service as unknown as { getWorkspaceById(id: string): { leadAgentId?: string | null; leadState?: string | null } | null })
        .getWorkspaceById(wsId)
    assert.equal(leadLock()?.leadAgentId, agent.id, 'the agent starts as lead')
    assert.equal(leadLock()?.leadState, 'provisional', 'and holds the lock provisionally, so clearing it would null lead_agent_id')

    // The window this guard closes is narrow and has to be hit exactly: after the lead set has
    // been selected from post-expiry state, but before the workspaces row is written. The sweep
    // calls getWorkspaceById several times, and the early calls happen before the expiry write —
    // rebinding there is caught by the post-write SELECT instead and proves nothing about this
    // guard. Gating on the agent already reading 'expired' picks out the lead-clearing loop's own
    // call, which is the only one that runs after the expiry and after the SELECT. Flipping status
    // back to 'active' is the row-level effect an agent_register has.
    const baseDeps = (service as unknown as { agentLivenessReaperDeps(): Record<string, unknown> }).agentLivenessReaperDeps()
    const currentStatus = () =>
      (db.raw().prepare(`SELECT status FROM agent_instances WHERE id = ?`).get(agent.id) as { status: string }).status
    let rebound = false
    const racingDeps = {
      ...baseDeps,
      getWorkspaceById: (id: string) => {
        if (!rebound && currentStatus() === 'expired') {
          rebound = true
          db.raw().prepare(`UPDATE agent_instances SET status = 'active', exit_reason = NULL WHERE id = ?`).run(agent.id)
        }
        return (baseDeps.getWorkspaceById as (value: string) => unknown)(id)
      }
    } as Parameters<typeof expireStaleAgentsSqlite>[0]

    expireStaleAgentsSqlite(racingDeps, wsId)

    assert.equal(rebound, true, 'the injected rebind ran inside the lead-clearing loop')
    assert.equal(
      leadLock()?.leadAgentId,
      agent.id,
      'an agent that came back to life before the lead-clear write keeps its lead lock'
    )
    assert.equal(leadLock()?.leadState, 'provisional', 'and its lead state is left alone')
  } finally {
    await db.close()
  }
})

test('assignment recovery never takes tasks from an agent that is live again', () => {
  const updates: unknown[][] = []
  const staleAgent = { id: 'claude-reborn', workspaceId: 'ws-bx-recovery', family: 'claude' }
  const deps = {
    db: {
      prepare(sql: string) {
        if (sql.includes('UPDATE tasks')) {
          return { run: (...args: unknown[]) => { updates.push(args); return { changes: 1 } } }
        }
        if (sql.includes('FROM task_events')) return { all: () => [] }
        return {
          all: () => [{
            id: 'task-1',
            title: 'Held by the reborn agent',
            status: 'in_progress',
            metadataJson: JSON.stringify({ assignedAgentId: staleAgent.id, requiredRoles: ['dev'] })
          }]
        }
      }
    },
    namespace: 'work',
    // The sweep decided this id was gone; by the time recovery reads the roster it is registered
    // again, and its tasks are no longer free to take.
    listActiveAgentInstances: () => [{ id: staleAgent.id, family: 'claude', roles: ['dev'], isLead: false, metadata: null }],
    insertTaskEvent: () => {},
    postChannelMessage: async () => {}
  } as unknown as Parameters<typeof recoverTasksFromStaleAssignmentsSqlite>[0]

  const recovered = recoverTasksFromStaleAssignmentsSqlite(deps, staleAgent.workspaceId, [staleAgent], '2026-08-02T00:00:00.000Z')

  assert.equal(recovered, 0, 'a live agent keeps its assignment')
  assert.deepEqual(updates, [], 'no task row is rewritten')
})

test('a rebind after the roster snapshot still leaves the task with the live agent', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-bx-recovery-race'
    service.upsertWorkspace({ id: wsId, title: 'Recovery race', paths: ['/tmp/ws-bx-recovery-race'] })
    const agent = await boundAgent(service, wsId, 'sess-race', DEAD_PID)
    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Held across the race',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        assignedAgentId: agent.id,
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })

    const baseDeps = (service as unknown as {
      assignmentRecoveryStoreDeps(): Parameters<typeof recoverTasksFromStaleAssignmentsSqlite>[0]
    }).assignmentRecoveryStoreDeps()
    const raw = db.raw()

    // The identity is gone when the pass opens, so the roster snapshot legitimately excludes it and
    // recovery decides to take the task. Expired directly rather than through expireStaleAgents,
    // which would run its own recovery pass and take the assignment before this one starts.
    raw.prepare(`UPDATE agent_instances SET status = 'expired' WHERE id = ?`).run(agent.id)
    raw.prepare(`UPDATE sessions SET status = 'ended' WHERE agent_id = ?`).run(agent.id)
    raw.prepare(`UPDATE terminal_bindings SET status = 'transport_dead' WHERE agent_id = ?`).run(agent.id)
    assert.equal(await isActive(service, wsId, agent.id), false, 'setup: the assignee is dead when the pass opens')

    // The rebind lands after that snapshot and before the write — the window a second roster read
    // cannot close, because on the Postgres path there is an await between the two. Reactivating
    // the agent row on a live session is the row-level effect of an agent_register.
    let rebound = false
    const racingDeps = {
      ...baseDeps,
      db: {
        prepare: (sql: string) => {
          if (sql.includes('FROM task_events') && !rebound) {
            rebound = true
            raw.prepare(`UPDATE agent_instances SET status = 'active', exit_reason = NULL, updated_at = ? WHERE id = ?`)
              .run(new Date().toISOString(), agent.id)
            raw.prepare(`UPDATE sessions SET status = 'active', pid = ?, updated_at = ? WHERE agent_id = ?`)
              .run(process.pid, new Date().toISOString(), agent.id)
          }
          return raw.prepare(sql)
        }
      }
    } as Parameters<typeof recoverTasksFromStaleAssignmentsSqlite>[0]

    const recovered = recoverTasksFromStaleAssignmentsSqlite(
      racingDeps,
      wsId,
      [{ id: agent.id, workspaceId: wsId, family: 'claude' }],
      '2026-08-02T00:00:00.000Z'
    )

    assert.equal(rebound, true, 'setup: the injected rebind ran after the roster snapshot')
    assert.equal(recovered, 0, 'a write that changed nothing must not be counted as a recovery')

    const row = raw.prepare(`SELECT status, metadata_json as metadataJson FROM tasks WHERE id = ?`)
      .get(task.id) as { status: string; metadataJson: string }
    const metadata = JSON.parse(row.metadataJson)
    assert.equal(metadata.assignedAgentId, agent.id, 'the rebound agent keeps its assignment')
    assert.equal(metadata.assignmentRecoveredFrom, undefined, 'and the task carries no recovery trace')
    assert.equal(row.status, 'ready', 'the stage is left where the live agent left it')

    const events = raw.prepare(`SELECT payload_json as payloadJson FROM task_events WHERE task_id = ?`)
      .all(task.id) as Array<{ payloadJson: string | null }>
    assert.equal(
      events.some((entry) => String(entry.payloadJson).includes('assignmentRecovery')),
      false,
      'no recovery event is emitted for a write that never landed'
    )

    // Positive control on the same real schema: with no rebind in the window the guard must let the
    // write through, otherwise every assertion above would hold for a recovery that can never run.
    raw.prepare(`UPDATE agent_instances SET status = 'expired' WHERE id = ?`).run(agent.id)
    raw.prepare(`UPDATE sessions SET status = 'ended' WHERE agent_id = ?`).run(agent.id)
    const recoveredWithoutRace = recoverTasksFromStaleAssignmentsSqlite(
      baseDeps,
      wsId,
      [{ id: agent.id, workspaceId: wsId, family: 'claude' }],
      '2026-08-02T00:00:00.000Z'
    )
    assert.equal(recoveredWithoutRace, 1, 'an assignee that stays dead through the write is still recovered')
  } finally {
    await db.close()
  }
})

test('postgres recovery emits nothing when the guarded write matches no row', async () => {
  const events: unknown[] = []
  const staleAgent = { id: 'claude-reborn-pg', workspaceId: 'ws-bx-pg-race', family: 'claude' }
  const queries: Array<{ sql: string; params: unknown[] }> = []
  const pool = {
    async query(sql: string, params: unknown[] = []) {
      queries.push({ sql, params })
      // The guard is a WHERE clause, so a rebind between the snapshot and the write shows up here
      // as a write that matched nothing — the only signal the async path can rely on.
      if (sql.includes('UPDATE tasks')) return { rows: [], rowCount: 0 }
      if (sql.includes('INSERT INTO task_events')) {
        events.push(params)
        return { rows: [], rowCount: 1 }
      }
      if (sql.includes('FROM task_events')) return { rows: [] }
      if (sql.includes('FROM agent_instances')) return { rows: [] }
      if (sql.includes('FROM tasks')) {
        return {
          rows: [{
            id: 'task-1',
            title: 'Held by the reborn agent',
            status: 'in_progress',
            metadataJson: JSON.stringify({ assignedAgentId: staleAgent.id, requiredRoles: ['dev'] })
          }]
        }
      }
      return { rows: [] }
    }
  } as unknown as import('pg').Pool

  const deps = {
    db: undefined,
    namespace: 'work',
    listActiveAgentInstances: () => [],
    insertTaskEvent: () => undefined,
    postChannelMessage: async () => {}
  } as unknown as Parameters<typeof recoverTasksFromStaleAssignmentsPostgres>[0]

  const recovered = await recoverTasksFromStaleAssignmentsPostgres(
    deps,
    staleAgent.workspaceId,
    [staleAgent],
    '2026-08-02T00:00:00.000Z',
    pool
  )

  assert.equal(recovered, 0, 'a write that matched no row is not a recovery')
  assert.deepEqual(events, [], 'and emits no recovery event')

  const update = queries.find((entry) => entry.sql.includes('UPDATE tasks'))
  assert.equal(update?.params[5], staleAgent.id, 'the guard is bound to the assignee it is taking work from')
  assert.equal(update?.params[6], staleAgent.workspaceId, 'and scoped to this workspace')
})

test('postgres recovery judges liveness exactly as the canonical roster does, bindings included', async () => {
  // An agent whose session heartbeat has aged out but whose terminal binding is still live is live
  // by `listActiveAgentInstancesAsync`, so recovery must not take its work — neither when it picks
  // the pass's live set nor when it writes. Both statements are built from one clause here; the
  // regression is that either one drops the binding half or relaxes the timestamp pair.
  const queries: Array<{ sql: string; params: unknown[] }> = []
  const pool = {
    async query(sql: string, params: unknown[] = []) {
      queries.push({ sql, params })
      if (sql.includes('UPDATE tasks')) return { rows: [], rowCount: 1 }
      if (sql.includes('FROM tasks')) {
        return {
          rows: [{
            id: 'task-1',
            title: 'Held by an agent that still owns its pane',
            status: 'in_progress',
            metadataJson: JSON.stringify({ assignedAgentId: 'claude-binding-only', requiredRoles: ['dev'] })
          }]
        }
      }
      return { rows: [] }
    }
  } as unknown as import('pg').Pool

  const deps = {
    db: undefined,
    namespace: 'work',
    listActiveAgentInstances: () => [],
    insertTaskEvent: () => undefined,
    postChannelMessage: async () => {}
  } as unknown as Parameters<typeof recoverTasksFromStaleAssignmentsPostgres>[0]

  await recoverTasksFromStaleAssignmentsPostgres(
    deps,
    'ws-bx-pg-liveness',
    [{ id: 'claude-binding-only', workspaceId: 'ws-bx-pg-liveness', family: 'claude' }],
    '2026-08-02T00:00:00.000Z',
    pool
  )

  const snapshot = queries.find((entry) => entry.sql.includes('FROM agent_instances ai') && entry.sql.includes('"roleJson"'))
  const update = queries.find((entry) => entry.sql.includes('UPDATE tasks'))
  assert.ok(snapshot, 'the pass reads a live-agent snapshot')
  assert.ok(update, 'and writes through the guard')

  const liveClauseOf = (sql: string) => sql.slice(sql.indexOf('( (s.id IS NOT NULL'), sql.indexOf("tb.status = 'live') )") + "tb.status = 'live') )".length)
  const snapshotClause = liveClauseOf(snapshot!.sql)
  const updateClause = liveClauseOf(update!.sql)

  assert.ok(snapshotClause.includes("FROM terminal_bindings tb"), 'the snapshot counts a live terminal binding as liveness')
  assert.ok(updateClause.includes("FROM terminal_bindings tb"), 'and so does the guarded write')
  assert.ok(
    /s\.updated_at > \$\d+ AND ai\.updated_at > \$\d+/.test(snapshotClause),
    'the snapshot requires both heartbeats fresh, as the canonical roster does'
  )
  assert.equal(
    snapshotClause.replace(/\$\d+/g, '$?'),
    updateClause.replace(/\$\d+/g, '$?'),
    'guard and snapshot must judge liveness identically or the pass decides one thing and writes another'
  )
})

test('boundSessionProcessIsProvenDead only fires on proven death of a bound identity', () => {
  const row = (over: Record<string, unknown>) =>
    ({ id: 'a1', workspaceId: 'ws', family: 'claude', sessionPid: null, sessionId: 'sess', hasLiveBinding: 1, ...over }) as any

  assert.equal(boundSessionProcessIsProvenDead(row({ sessionPid: DEAD_PID }), []), true, 'dead bound pid is proof')
  assert.equal(
    boundSessionProcessIsProvenDead(row({ sessionPid: DEAD_PID, hasLiveBinding: 0 }), []),
    false,
    'an unbound identity has no pane-owned process to prove anything about'
  )
  assert.equal(boundSessionProcessIsProvenDead(row({ sessionPid: process.pid }), []), false, 'a live pid wins')
  assert.equal(boundSessionProcessIsProvenDead(row({}), []), false, 'no pid and no claim is no evidence')
  assert.equal(
    boundSessionProcessIsProvenDead(row({}), [{ agentId: 'a1', sessionId: 'other', watchPid: DEAD_PID }]),
    false,
    'a claim naming another session proves nothing about this one'
  )
  assert.equal(
    boundSessionProcessIsProvenDead(row({}), [{ agentId: 'a1', sessionId: 'sess', watchPid: DEAD_PID }]),
    true,
    'a dead watch pid on this exact session is proof'
  )
  assert.equal(
    boundSessionProcessIsProvenDead(row({}), [{ agentId: 'a1', sessionId: 'sess', watchPid: process.pid }]),
    false,
    'a live watch pid on this exact session keeps the identity'
  )
})
