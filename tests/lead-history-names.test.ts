import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { startWebServer } from '../src/web/server.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { partialServiceOptions } from './support/service-options.js'

// Finding c8f2194c (task 8bd5e861): lead history must name a former lead that has since left the
// active roster, and must never borrow a name from another workspace's agent.

test('lead-transition history names departed agents of the workspace and only those', async () => {
  const db = await createTestMemoryDb()
  const runtime = await startWebServer({ host: '127.0.0.1', port: 0, db })
  const service = new MemoryService(db, partialServiceOptions({ namespace: 'work', schedulerDisabled: true, backgroundTimersDisabled: true }))
  try {
    await service.upsertWorkspaceAsync({ id: 'ws-hist', title: 'History', paths: ['/tmp/ws-hist'] })
    await service.upsertWorkspaceAsync({ id: 'ws-other', title: 'Other', paths: ['/tmp/ws-other'] })
    const formerLead = await service.registerAgentInstance({ workspaceId: 'ws-hist', family: 'codex', roles: ['lead'], claimLeadIfMissing: true })
    const stranger = await service.registerAgentInstance({ workspaceId: 'ws-other', family: 'claude', roles: ['dev'] })
    await service.unregisterAgentInstanceAsync(formerLead.id, 'left the workspace')
    db.getAdapter().requireSqlite().prepare(`
      INSERT INTO lead_transitions (id, workspace_id, prev_lead_agent_id, new_lead_agent_id, trigger, actor_agent_id, created_at)
      VALUES ('t-foreign', 'ws-hist', ?, NULL, 'manual', ?, ?)
    `).run(formerLead.id, stranger.id, new Date().toISOString())

    const body = await (await fetch(`http://${runtime.host}:${runtime.port}/api/workspaces/lead-transitions?workspaceId=ws-hist`)).json() as {
      transitions: Array<{ prevLeadAgentId?: string; actorAgentId?: string }>
      agentNames: Record<string, string>
    }
    assert.ok(body.transitions.some((transition) => transition.prevLeadAgentId === formerLead.id))
    assert.equal(body.agentNames[formerLead.id], formerLead.displayName, 'the departed former lead keeps its name')
    assert.notEqual(formerLead.displayName, formerLead.id)
    assert.equal(body.agentNames[stranger.id], undefined, 'an agent of another workspace is not named in this history')
  } finally {
    await runtime.close()
    await service.close()
    await db.close()
  }
})

test('conversation messages are named from the agent record when stored without a name or with the raw id', async () => {
  const db = await createTestMemoryDb()
  const runtime = await startWebServer({ host: '127.0.0.1', port: 0, db })
  const service = new MemoryService(db, partialServiceOptions({ namespace: 'work', schedulerDisabled: true, backgroundTimersDisabled: true }))
  try {
    await service.upsertWorkspaceAsync({ id: 'ws-conv', title: 'Conversation', paths: ['/tmp/ws-conv'] })
    await service.upsertWorkspaceAsync({ id: 'ws-elsewhere', title: 'Elsewhere', paths: ['/tmp/ws-elsewhere'] })
    const lead = await service.registerAgentInstance({ workspaceId: 'ws-conv', family: 'codex', roles: ['lead'], claimLeadIfMissing: true })
    const stranger = await service.registerAgentInstance({ workspaceId: 'ws-elsewhere', family: 'claude', roles: ['dev'] })
    const insert = db.getAdapter().requireSqlite().prepare(`
      INSERT INTO conversation_messages (workspace_id, agent_id, display_name, role, content, occurred_at, source_id, created_at, lineage_key, redaction_state)
      VALUES ('ws-conv', ?, ?, 'agent', ?, ?, ?, ?, ?, 'redacted')
    `)
    const now = new Date().toISOString()
    insert.run(lead.id, null, 'no stored name', now, 'src-1', now, lead.id)
    insert.run(lead.id, lead.id, 'raw id stored as name', now, 'src-2', now, lead.id)
    insert.run(stranger.id, null, 'foreign agent', now, 'src-3', now, stranger.id)

    const body = await (await fetch(`http://${runtime.host}:${runtime.port}/api/conversation?workspaceId=ws-conv`)).json() as {
      messages: Array<{ agentId: string; displayName?: string; content: string }>
    }
    const byContent = new Map(body.messages.map((message) => [message.content, message]))
    assert.equal(byContent.get('no stored name')?.displayName, lead.displayName)
    assert.equal(byContent.get('raw id stored as name')?.displayName, lead.displayName)
    assert.equal(byContent.get('foreign agent')?.displayName, undefined, 'an agent of another workspace is not named here')
    assert.notEqual(lead.displayName, lead.id)
  } finally {
    await runtime.close()
    await service.close()
    await db.close()
  }
})
