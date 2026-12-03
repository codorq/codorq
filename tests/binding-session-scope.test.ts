// Task 3a178ff2: a tmux session is a terminal layout, not a workspace boundary. One tmux
// session legitimately hosts panes from several workspaces, and one workspace legitimately
// spans several tmux sessions. Pane ownership is the only real invariant, so these tests pin
// both topologies plus the pane-level hijack protection that must survive them.
import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'

test('a second workspace can bind its own pane in a tmux session another workspace already uses', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db)

  await service.upsertWorkspaceAsync({ id: 'other-ws', title: 'Other', paths: ['/other'] })
  await service.upsertWorkspaceAsync({ id: 'codorq-runtime', title: 'Codorq Runtime', paths: ['/codorq'] })

  const foreign = await service.registerAgentInstance({ workspaceId: 'other-ws', family: 'claude', roles: ['dev'] })
  const mine = await service.registerAgentInstance({ workspaceId: 'codorq-runtime', family: 'claude', roles: ['dev'] })

  await service.createTerminalBinding({
    workspaceId: 'other-ws',
    agentId: foreign.id,
    tmuxSessionName: 'tns-codorq',
    tmuxWindowIndex: 1,
    tmuxPaneIndex: 3
  })

  const binding = await service.createTerminalBinding({
    workspaceId: 'codorq-runtime',
    agentId: mine.id,
    tmuxSessionName: 'tns-codorq',
    tmuxWindowIndex: 1,
    tmuxPaneIndex: 4
  })

  assert.equal(binding.workspaceId, 'codorq-runtime')
  assert.equal(binding.tmuxSessionName, 'tns-codorq')
  assert.equal(binding.tmuxPaneIndex, 4)
  await db.close()
})

test('one workspace can hold bindings across several tmux sessions', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db)

  await service.upsertWorkspaceAsync({ id: 'codorq-runtime', title: 'Codorq Runtime', paths: ['/codorq'] })

  const first = await service.registerAgentInstance({ workspaceId: 'codorq-runtime', family: 'claude', roles: ['dev'] })
  const second = await service.registerAgentInstance({ workspaceId: 'codorq-runtime', family: 'codex', roles: ['dev'] })

  const a = await service.createTerminalBinding({
    workspaceId: 'codorq-runtime',
    agentId: first.id,
    tmuxSessionName: 'tns-codorq',
    tmuxWindowIndex: 0,
    tmuxPaneIndex: 1
  })
  const b = await service.createTerminalBinding({
    workspaceId: 'codorq-runtime',
    agentId: second.id,
    tmuxSessionName: 'tns-side-session',
    tmuxWindowIndex: 0,
    tmuxPaneIndex: 1
  })

  assert.equal(a.tmuxSessionName, 'tns-codorq')
  assert.equal(b.tmuxSessionName, 'tns-side-session')
  await db.close()
})

test('sharing a tmux session does not let a foreign workspace take a live pane', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db)

  await service.upsertWorkspaceAsync({ id: 'other-ws', title: 'Other', paths: ['/other'] })
  await service.upsertWorkspaceAsync({ id: 'codorq-runtime', title: 'Codorq Runtime', paths: ['/codorq'] })

  const owner = await service.registerAgentInstance({ workspaceId: 'codorq-runtime', family: 'claude', roles: ['dev'] })
  const intruder = await service.registerAgentInstance({ workspaceId: 'other-ws', family: 'claude', roles: ['dev'] })

  await service.createTerminalBinding({
    workspaceId: 'codorq-runtime',
    agentId: owner.id,
    tmuxSessionName: 'tns-codorq',
    tmuxWindowIndex: 1,
    tmuxPaneIndex: 4
  })

  await assert.rejects(
    service.createTerminalBinding({
      workspaceId: 'other-ws',
      agentId: intruder.id,
      tmuxSessionName: 'tns-codorq',
      tmuxWindowIndex: 1,
      tmuxPaneIndex: 4
    }),
    /already bound to live agent/
  )
  await db.close()
})

// The pane check treats a rebind as "the same agent" when displayName / logicalName /
// operatorLabel match. Those labels are only unique inside a workspace, so a foreign
// workspace whose agent happens to carry the same label must not be able to reattach a
// live pane through that path.
test('a same-label agent from another workspace cannot reattach a live pane', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db)

  await service.upsertWorkspaceAsync({ id: 'other-ws', title: 'Other', paths: ['/other'] })
  await service.upsertWorkspaceAsync({ id: 'codorq-runtime', title: 'Codorq Runtime', paths: ['/codorq'] })

  const owner = await service.registerAgentInstance({
    workspaceId: 'codorq-runtime',
    family: 'claude',
    roles: ['dev'],
    metadata: { logicalDisplayName: 'claude-1' }
  })
  const intruder = await service.registerAgentInstance({
    workspaceId: 'other-ws',
    family: 'claude',
    roles: ['dev'],
    metadata: { logicalDisplayName: 'claude-1' }
  })
  assert.equal(owner.logicalName, intruder.logicalName)

  await service.createTerminalBinding({
    workspaceId: 'codorq-runtime',
    agentId: owner.id,
    tmuxSessionName: 'tns-codorq',
    tmuxWindowIndex: 1,
    tmuxPaneIndex: 4
  })

  await assert.rejects(
    service.createTerminalBinding({
      workspaceId: 'other-ws',
      agentId: intruder.id,
      tmuxSessionName: 'tns-codorq',
      tmuxWindowIndex: 1,
      tmuxPaneIndex: 4
    }),
    /already bound to live agent/
  )
  await db.close()
})
