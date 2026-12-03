import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'

test('cross-workspace takeover attempt', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db)

  await service.upsertWorkspaceAsync({ id: 'ws-a', title: 'WS A', paths: ['/a'] })
  await service.upsertWorkspaceAsync({ id: 'ws-b', title: 'WS B', paths: ['/b'] })

  const agentA = await service.registerAgentInstance({ workspaceId: 'ws-a', family: 'claude', roles: ['dev'] })
  const agentB = await service.registerAgentInstance({ workspaceId: 'ws-b', family: 'claude', roles: ['dev'] })

  await service.createTerminalBinding({
    workspaceId: 'ws-a',
    agentId: agentA.id,
    tmuxSessionName: 'tns-ws-ws-a',
    tmuxWindowIndex: 1,
    tmuxPaneIndex: 1
  })

  // Try to bind the same pane from a different workspace
  await assert.rejects(
    service.createTerminalBinding({
      workspaceId: 'ws-b',
      agentId: agentB.id,
      tmuxSessionName: 'tns-ws-ws-a',
      tmuxWindowIndex: 1,
      tmuxPaneIndex: 1
    }),
    /unrelated to workspace|is already bound to live agent/
  )
  await db.close()
})

test('same-agent rebind', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db)

  await service.upsertWorkspaceAsync({ id: 'ws-a', title: 'WS A', paths: ['/a'] })

  const agentA = await service.registerAgentInstance({ workspaceId: 'ws-a', family: 'claude', roles: ['dev'] })

  await service.createTerminalBinding({
    workspaceId: 'ws-a',
    agentId: agentA.id,
    tmuxSessionName: 'tns-ws-ws-a',
    tmuxWindowIndex: 1,
    tmuxPaneIndex: 1
  })

  // Same agent rebinds the same pane (no error)
  const b2 = await service.createTerminalBinding({
    workspaceId: 'ws-a',
    agentId: agentA.id,
    tmuxSessionName: 'tns-ws-ws-a',
    tmuxWindowIndex: 1,
    tmuxPaneIndex: 1
  })
  
  assert.ok(b2)
  await db.close()
})

test('expired-owner reclaim', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db)

  await service.upsertWorkspaceAsync({ id: 'ws-a', title: 'WS A', paths: ['/a'] })

  const agentA = await service.registerAgentInstance({ workspaceId: 'ws-a', family: 'claude', roles: ['dev'] })
  await service.createTerminalBinding({
    workspaceId: 'ws-a',
    agentId: agentA.id,
    tmuxSessionName: 'tns-ws-ws-a',
    tmuxWindowIndex: 1,
    tmuxPaneIndex: 1
  })

  db.raw().prepare(`UPDATE agent_instances SET status = 'expired' WHERE id = ?`).run(agentA.id)

  const agentA2 = await service.registerAgentInstance({ workspaceId: 'ws-a', family: 'claude', roles: ['dev'] })

  // New agent can reclaim expired agent's pane
  const b2 = await service.createTerminalBinding({
    workspaceId: 'ws-a',
    agentId: agentA2.id,
    tmuxSessionName: 'tns-ws-ws-a',
    tmuxWindowIndex: 1,
    tmuxPaneIndex: 1
  })
  assert.ok(b2)
  await db.close()
})

// Task 3a178ff2: this test used to assert that the first workspace to bind a pane in a tmux
// session owned the whole session name, so any other workspace was rejected. That premise was
// wrong — one tmux session hosts panes of several workspaces — and it took the whole fleet
// offline once `codorq` had a binding from another workspace. Hijack protection is per pane, so
// a foreign workspace is rejected on the *held pane* and accepted on a free one.
test('shared tmux session rejects the held pane and allows a free one', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db)

  await service.upsertWorkspaceAsync({ id: 'ws-a', title: 'WS A', paths: ['/a'] })
  await service.upsertWorkspaceAsync({ id: 'ws-b', title: 'WS B', paths: ['/b'] })

  const agentA = await service.registerAgentInstance({ workspaceId: 'ws-a', family: 'claude', roles: ['dev'] })
  const agentB = await service.registerAgentInstance({ workspaceId: 'ws-b', family: 'claude', roles: ['dev'] })

  await service.createTerminalBinding({
    workspaceId: 'ws-a',
    agentId: agentA.id,
    tmuxSessionName: 'tns-shared-session',
    tmuxWindowIndex: 0,
    tmuxPaneIndex: 1
  })

  await assert.rejects(
    service.createTerminalBinding({
      workspaceId: 'ws-b',
      agentId: agentB.id,
      tmuxSessionName: 'tns-shared-session',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 1
    }),
    /already bound to live agent '.*' of a different workspace 'ws-a'/
  )

  const free = await service.createTerminalBinding({
    workspaceId: 'ws-b',
    agentId: agentB.id,
    tmuxSessionName: 'tns-shared-session',
    tmuxWindowIndex: 0,
    tmuxPaneIndex: 2
  })
  assert.equal(free.workspaceId, 'ws-b')
  await db.close()
})
