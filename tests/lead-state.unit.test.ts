import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createTestMemoryDb } from './support/memory-db.js'
import {
  setWorkspaceLead,
  listLeadTransitions,
  recordLeadTransition,
  type LeadStateDeps,
  type LeadStateAgent,
  type LeadStateWorkspace
} from '../src/core/lead-state.js'

interface SetupOptions {
  workspace?: Partial<LeadStateWorkspace>
  agents?: Array<Partial<LeadStateAgent> & Pick<LeadStateAgent, 'id'>>
}

interface SetupResult {
  db: Awaited<ReturnType<typeof createTestMemoryDb>>
  deps: LeadStateDeps
  events: Array<{ action: string; entity: string; metadata?: Record<string, unknown> }>
  liveEvents: Array<{ type: string; workspaceId?: string; payload: Record<string, unknown> }>
  workspaceStore: Map<string, LeadStateWorkspace>
  agentStore: Map<string, LeadStateAgent>
}

async function setup(options: SetupOptions = {}): Promise<SetupResult> {
  const db = await createTestMemoryDb()
  const adapter = db.getAdapter()
  const sqlite = adapter.requireSqlite()
  const now = new Date().toISOString()

  const wsId = options.workspace?.id || 'ws1'
  const wsLeadState = options.workspace?.leadState || 'missing'
  const wsLeadAgentId = options.workspace?.leadAgentId
  sqlite.prepare(`INSERT INTO workspaces (id, title, namespace, primary_path, status, lead_agent_id, lead_state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    wsId,
    options.workspace?.title || 'Test WS',
    options.workspace?.namespace || 'work',
    options.workspace?.primaryPath || '/test',
    options.workspace?.status || 'active',
    wsLeadAgentId || null,
    wsLeadState,
    now,
    now
  )

  const workspaceStore = new Map<string, LeadStateWorkspace>([
    [wsId, {
      id: wsId,
      title: options.workspace?.title || 'Test WS',
      namespace: options.workspace?.namespace || 'work',
      paths: ['/test'],
      primaryPath: options.workspace?.primaryPath || '/test',
      status: options.workspace?.status || 'active',
      leadAgentId: wsLeadAgentId,
      leadState: wsLeadState,
      createdAt: now,
      updatedAt: now
    }]
  ])

  const agentStore = new Map<string, LeadStateAgent>()
  const agents = options.agents || [{ id: 'agent1' }]
  for (const a of agents) {
    const agentRecord: LeadStateAgent = {
      id: a.id,
      workspaceId: a.workspaceId || wsId,
      status: a.status || 'active',
      roles: a.roles || ['dev'],
      sessionId: a.sessionId
    }
    agentStore.set(a.id, agentRecord)
    if (agentRecord.workspaceId !== wsId) {
      const existsRow = sqlite.prepare(`SELECT id FROM workspaces WHERE id = ?`).get(agentRecord.workspaceId)
      if (!existsRow) {
        sqlite.prepare(`INSERT INTO workspaces (id, title, namespace, primary_path, status, lead_agent_id, lead_state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          agentRecord.workspaceId,
          'Other WS',
          'work',
          '/other',
          'active',
          null,
          'missing',
          now,
          now
        )
      }
    }
    sqlite.prepare(`INSERT INTO agent_instances (id, workspace_id, family, display_name, role_json, session_id, is_lead, lead_state, status, registered_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      agentRecord.id,
      agentRecord.workspaceId,
      'claude',
      agentRecord.id,
      JSON.stringify(agentRecord.roles),
      agentRecord.sessionId || null,
      0,
      null,
      agentRecord.status,
      now,
      now
    )
    if (agentRecord.sessionId) {
      sqlite.prepare(`INSERT INTO sessions (id, agent, workspace_id, title, host_id, status, started_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        agentRecord.sessionId,
        agentRecord.id,
        agentRecord.workspaceId,
        'session',
        'host',
        'active',
        now,
        now,
        now
      )
    }
  }

  const events: Array<{ action: string; entity: string; metadata?: Record<string, unknown> }> = []
  const liveEvents: Array<{ type: string; workspaceId?: string; payload: Record<string, unknown> }> = []

  const deps: LeadStateDeps = {
    adapter,
    namespace: 'work',
    getWorkspaceById: (id) => {
      const row = sqlite.prepare(`SELECT id, title, namespace, primary_path as primaryPath, status, lead_agent_id as leadAgentId, lead_state as leadState, created_at as createdAt, updated_at as updatedAt FROM workspaces WHERE id = ?`).get(id) as any
      if (!row) return null
      return {
        id: row.id,
        title: row.title,
        namespace: row.namespace,
        paths: [row.primaryPath].filter(Boolean),
        primaryPath: row.primaryPath || undefined,
        status: row.status,
        leadAgentId: row.leadAgentId || undefined,
        leadState: row.leadState,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt
      }
    },
    getWorkspaceByIdAsync: async (id) => deps.getWorkspaceById(id),
    getAgentInstanceById: (id) => {
      const row = sqlite.prepare(`SELECT id, workspace_id as workspaceId, role_json as roleJson, session_id as sessionId, status FROM agent_instances WHERE id = ?`).get(id) as any
      if (!row) return null
      return {
        id: row.id,
        workspaceId: row.workspaceId,
        status: row.status,
        roles: JSON.parse(row.roleJson || '[]'),
        sessionId: row.sessionId || undefined
      }
    },
    getAgentInstanceByIdAsync: async (id) => deps.getAgentInstanceById(id),
    publishLiveEvent: (type, workspaceId, payload) => { liveEvents.push({ type, workspaceId, payload }) },
    logEvent: (event) => { events.push({ action: event.action, entity: event.entity, metadata: event.metadata }) }
  }

  return { db, deps, events, liveEvents, workspaceStore, agentStore }
}

test('setWorkspaceLead happy path: assigns lead, records transition, publishes event', async () => {
  const { db, deps, events, liveEvents } = await setup({
    agents: [{ id: 'agent1', sessionId: 'session1' }]
  })
  const result = setWorkspaceLead(deps, { workspaceId: 'ws1', agentId: 'agent1', actorAgentId: 'operator' })
  assert.equal(result.leadAgentId, 'agent1')
  assert.equal(result.leadState, 'locked')

  const writeEvent = events.find((e) => e.action === 'write' && e.entity === 'workspace_lead')
  assert.ok(writeEvent, 'workspace_lead write event emitted')
  assert.equal((writeEvent.metadata as any).leadAgentId, 'agent1')
  assert.equal((writeEvent.metadata as any).trigger, 'manual')

  const transitionEvent = events.find((e) => e.entity === 'workspace_lead_transition')
  assert.ok(transitionEvent, 'lead transition event emitted')

  const live = liveEvents.find((e) => e.type === 'workspace.updated')
  assert.ok(live, 'workspace.updated live event published')
  assert.equal((live.payload as any).leadState, 'locked')

  const transitions = listLeadTransitions(deps, 'ws1', 10)
  assert.equal(transitions.length, 1)
  assert.equal(transitions[0].newLeadAgentId, 'agent1')
  assert.equal(transitions[0].newLeadState, 'locked')
  assert.equal(transitions[0].trigger, 'manual')

  await db.close()
})

test('setWorkspaceLead with null agentId clears lead', async () => {
  const { db, deps, events } = await setup({
    workspace: { leadAgentId: 'agent1', leadState: 'locked' },
    agents: [{ id: 'agent1' }]
  })
  const result = setWorkspaceLead(deps, { workspaceId: 'ws1', agentId: null, actorAgentId: 'operator' })
  assert.equal(result.leadAgentId, undefined)
  assert.equal(result.leadState, 'missing')

  const transitions = listLeadTransitions(deps, 'ws1', 10)
  assert.equal(transitions.length, 1)
  assert.equal(transitions[0].trigger, 'cleared')
  assert.equal(transitions[0].newLeadState, 'missing')

  const writeEvent = events.find((e) => e.action === 'write' && e.entity === 'workspace_lead')
  assert.equal((writeEvent!.metadata as any).leadAgentId, null)
  assert.equal((writeEvent!.metadata as any).trigger, 'cleared')

  await db.close()
})

test('setWorkspaceLead clear removes lead from prior agent role_json', async () => {
  const { db, deps } = await setup({
    workspace: { leadState: 'missing' },
    agents: [{ id: 'agent1' }]
  })
  const sqlite = db.getAdapter().requireSqlite()

  setWorkspaceLead(deps, { workspaceId: 'ws1', agentId: 'agent1', actorAgentId: 'operator', operatorOverride: true })
  const afterSet = sqlite.prepare('SELECT role_json FROM agent_instances WHERE id = ?').get('agent1') as { role_json: string }
  assert.ok((JSON.parse(afterSet.role_json) as string[]).includes('lead'), 'lead in role_json after set')

  setWorkspaceLead(deps, { workspaceId: 'ws1', agentId: null, actorAgentId: 'operator' })
  const afterClear = sqlite.prepare('SELECT role_json FROM agent_instances WHERE id = ?').get('agent1') as { role_json: string }
  assert.ok(!(JSON.parse(afterClear.role_json) as string[]).includes('lead'), 'lead stripped from role_json after clear')

  await db.close()
})

test('setWorkspaceLead rejects self-claim when active lead exists', async () => {
  const { db, deps, events } = await setup({
    workspace: { leadAgentId: 'agent2', leadState: 'locked' },
    agents: [{ id: 'agent1' }, { id: 'agent2' }]
  })
  assert.throws(
    () => setWorkspaceLead(deps, { workspaceId: 'ws1', agentId: 'agent1', actorAgentId: 'agent1' }),
    /Self-claim rejected: active lead exists/
  )
  const blocked = events.find((e) => e.action === 'lead_claim_blocked')
  assert.ok(blocked)
  assert.equal((blocked.metadata as any).reason, 'Self-claim rejected: active lead exists.')
  await db.close()
})

test('setWorkspaceLead rejects self-claim when foreign lead existed within 30 minutes', async () => {
  const { db, deps, events } = await setup({
    workspace: { leadState: 'missing' },
    agents: [{ id: 'agent1' }, { id: 'agent2' }]
  })
  recordLeadTransition(deps, {
    workspaceId: 'ws1',
    prevLeadAgentId: undefined,
    newLeadAgentId: 'agent2',
    trigger: 'manual',
    actorAgentId: 'agent2',
    prevLeadState: 'missing',
    newLeadState: 'locked'
  })
  assert.throws(
    () => setWorkspaceLead(deps, { workspaceId: 'ws1', agentId: 'agent1', actorAgentId: 'agent1' }),
    /Self-claim rejected: foreign lead existed within the last 30 minutes/
  )
  const blocked = events.find((e) => e.action === 'lead_claim_blocked')
  assert.ok(blocked)
  await db.close()
})

test('setWorkspaceLead allows self-claim when operatorOverride is true', async () => {
  const { db, deps } = await setup({
    workspace: { leadAgentId: 'agent2', leadState: 'locked' },
    agents: [{ id: 'agent1' }, { id: 'agent2' }]
  })
  const result = setWorkspaceLead(deps, { workspaceId: 'ws1', agentId: 'agent1', actorAgentId: 'agent1', operatorOverride: true })
  assert.equal(result.leadAgentId, 'agent1')
  assert.equal(result.leadState, 'locked')
  await db.close()
})

test('setWorkspaceLead throws when agent does not belong to workspace', async () => {
  const { db, deps } = await setup({
    agents: [{ id: 'agent1', workspaceId: 'ws-other' }]
  })
  assert.throws(
    () => setWorkspaceLead(deps, { workspaceId: 'ws1', agentId: 'agent1', actorAgentId: 'operator' }),
    /does not belong to workspace/
  )
  await db.close()
})

test('setWorkspaceLead throws when agent is not active', async () => {
  const { db, deps } = await setup({
    agents: [{ id: 'agent1', status: 'expired' }]
  })
  assert.throws(
    () => setWorkspaceLead(deps, { workspaceId: 'ws1', agentId: 'agent1', actorAgentId: 'operator' }),
    /Agent instance is not active/
  )
  await db.close()
})

test('listLeadTransitions returns most-recent first, honors limit', async () => {
  const { db, deps } = await setup()
  for (let i = 0; i < 5; i++) {
    recordLeadTransition(deps, {
      workspaceId: 'ws1',
      newLeadAgentId: `agent${i}`,
      trigger: 'manual',
      actorAgentId: 'operator',
      prevLeadState: 'missing',
      newLeadState: 'locked'
    })
    await new Promise((r) => setTimeout(r, 5))
  }
  const all = listLeadTransitions(deps, 'ws1', 10)
  assert.equal(all.length, 5)
  assert.equal(all[0].newLeadAgentId, 'agent4', 'most recent first')

  const limited = listLeadTransitions(deps, 'ws1', 2)
  assert.equal(limited.length, 2)

  await db.close()
})

test('listLeadTransitions throws on namespace mismatch', async () => {
  const { db, deps } = await setup({
    workspace: { namespace: 'other-ns' }
  })
  assert.throws(
    () => listLeadTransitions(deps, 'ws1', 10),
    /Workspace namespace mismatch/
  )
  await db.close()
})

test('recordLeadTransition writes row and emits event', async () => {
  const { db, deps, events } = await setup()
  const id = recordLeadTransition(deps, {
    workspaceId: 'ws1',
    prevLeadAgentId: undefined,
    newLeadAgentId: 'agent1',
    trigger: 'implicit-register',
    reason: 'Auto-claimed during register.',
    actorAgentId: 'agent1',
    prevLeadState: 'missing',
    newLeadState: 'provisional'
  })
  assert.ok(id)
  const transitions = listLeadTransitions(deps, 'ws1', 10)
  assert.equal(transitions.length, 1)
  assert.equal(transitions[0].id, id)
  assert.equal(transitions[0].trigger, 'implicit-register')
  assert.equal(transitions[0].newLeadState, 'provisional')

  const transitionEvent = events.find((e) => e.entity === 'workspace_lead_transition')
  assert.ok(transitionEvent)
  assert.equal((transitionEvent.metadata as any).trigger, 'implicit-register')

  await db.close()
})

test('setWorkspaceLead bumps bound session updated_at', async () => {
  const { db, deps } = await setup({
    agents: [{ id: 'agent1', sessionId: 'session1' }]
  })
  const sqlite = (deps.adapter as any).requireSqlite()
  await new Promise((r) => setTimeout(r, 10))
  setWorkspaceLead(deps, { workspaceId: 'ws1', agentId: 'agent1', actorAgentId: 'operator' })
  const session = sqlite.prepare(`SELECT updated_at FROM sessions WHERE id = ?`).get('session1') as any
  const original = sqlite.prepare(`SELECT created_at FROM sessions WHERE id = ?`).get('session1') as any
  assert.ok(session.updated_at > original.created_at, 'session updated_at bumped past original')
  await db.close()
})

test('setWorkspaceLead promotes agent role to lead', async () => {
  const { db, deps } = await setup({
    agents: [{ id: 'agent1', roles: ['dev', 'reviewer'] }]
  })
  setWorkspaceLead(deps, { workspaceId: 'ws1', agentId: 'agent1', actorAgentId: 'operator' })
  const sqlite = (deps.adapter as any).requireSqlite()
  const row = sqlite.prepare(`SELECT role_json as roleJson, is_lead as isLead, lead_state as leadState FROM agent_instances WHERE id = ?`).get('agent1') as any
  const roles = JSON.parse(row.roleJson)
  assert.deepEqual(roles, ['lead', 'dev', 'reviewer'])
  assert.equal(row.isLead, 1)
  assert.equal(row.leadState, 'locked')
  await db.close()
})

test('setWorkspaceLead clears previous lead bits on other agent instances', async () => {
  const { db, deps } = await setup({
    workspace: { leadAgentId: 'agent2', leadState: 'locked' },
    agents: [{ id: 'agent1' }, { id: 'agent2', roles: ['lead', 'dev'] }]
  })
  const sqlite = (deps.adapter as any).requireSqlite()
  sqlite.prepare(`UPDATE agent_instances SET is_lead = 1, lead_state = 'locked' WHERE id = ?`).run('agent2')

  setWorkspaceLead(deps, { workspaceId: 'ws1', agentId: 'agent1', actorAgentId: 'operator' })
  const prevLead = sqlite.prepare(`SELECT is_lead as isLead, lead_state as leadState FROM agent_instances WHERE id = ?`).get('agent2') as any
  assert.equal(prevLead.isLead, 0)
  assert.equal(prevLead.leadState, null)
  await db.close()
})
