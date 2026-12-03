import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { partialServiceOptions } from './support/service-options.js'
import { fixtureHome } from './support/fixture-home.js'

const macHome = fixtureHome('mac', 'test')

test('an auxiliary-only project owner selects the workspace; a new primary mapping does not migrate its existing agent', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codorq-workspace-identity-'))
  const db = await createTestMemoryDb({ dataDir: root, memoryDir: join(root, 'memory'), longTermMemoryPath: join(root, 'MEMORY.md') })
  const service = new MemoryService(db, partialServiceOptions({ namespace: 'work', dataDir: root,
    schedulerDisabled: true, backgroundTimersDisabled: true, agentWorktree: { enabled: false } }))
  try {
    const project = join(root, 'orb1', 'catalog')
    const foreignPaths = [join(root, 'harbor'), project]
    await service.upsertWorkspaceAsync({ id: 'foreign', title: 'Shared project owner', paths: foreignPaths })
    assert.equal((await service.workspaceResolveByPathAsync(project))?.id, 'foreign', 'an auxiliary path is still an explicit workspace claim')
    const agent = await service.registerAgentInstance({ workspaceId: 'foreign', family: 'claude', roles: ['dev'],
      sessionId: 'fixture-native-session', metadata: { operatorCallsign: 'cl-foreign-beta', operatorCallsignLiteral: true } })
    const before = await service.getAgentInstanceByIdAsync(agent.id)
    assert.ok(before)
    const task = await service.createTaskAsync({ listId: 'work::workspace-foreign', title: 'Existing foreign task', status: 'draft',
      metadata: { workspaceId: 'foreign', assignedAgentId: agent.id, requiredRoles: ['dev'] } })
    await service.upsertWorkspaceAsync({ id: 'orb1', title: 'Explicit primary owner', paths: [project] })
    // Touch the auxiliary owner after the primary owner: recency must not take the project back.
    await service.upsertWorkspaceAsync({ id: 'foreign', title: 'Shared project owner', paths: foreignPaths })
    assert.equal((await service.workspaceResolveByPathAsync(project))?.id, 'orb1')
    const after = await service.getAgentInstanceByIdAsync(agent.id)
    assert.equal(after?.workspaceId, before.workspaceId)
    assert.equal(after?.sessionId, before.sessionId)
    assert.equal(after?.displayName, before.displayName)
    assert.deepEqual(after?.roles, before.roles)
    const retained = await service.getTaskByIdAsync(task.id)
    assert.equal(retained?.listId, task.listId)
    assert.equal(retained?.metadata?.assignedAgentId, agent.id)
  } finally {
    await service.close()
    await db.close()
    rmSync(root, { recursive: true, force: true })
  }
})

// Equal-ranked owners of one path are an explicit ambiguity, never a recency pick: the newest
// workspace is not necessarily the caller's, and guessing it misroutes enrollment and pane titles
// (task 86c67ae1). Primary ownership still decides, and archived workspaces never match.
test('workspaceResolveByPath refuses equal primary owners regardless of recency and filters archived ones', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, partialServiceOptions({ namespace: 'work' }))
  const path = `${macHome}/project`

  await service.upsertWorkspaceAsync({ id: 'ws-A', title: 'Workspace A', paths: [path] })
  await new Promise(r => setTimeout(r, 10))
  await service.upsertWorkspaceAsync({ id: 'ws-B', title: 'Workspace B', paths: [path] })

  assert.equal(service.workspaceResolveByPath(path), null, 'two primary owners of one path resolve to no workspace')
  assert.deepEqual(await service.workspaceResolutionByPathAsync(path), { workspaceId: null, ambiguousWorkspaceIds: ['ws-A', 'ws-B'] })

  // Touching the older workspace makes it the newest; the answer must not follow recency.
  await new Promise(r => setTimeout(r, 10))
  await service.upsertWorkspaceAsync({ id: 'ws-A', title: 'Workspace A renamed', paths: [path] })
  assert.equal(service.workspaceResolveByPath(path), null)
  assert.deepEqual(await service.workspaceResolutionByPathAsync(path), { workspaceId: null, ambiguousWorkspaceIds: ['ws-A', 'ws-B'] })

  // Archiving one owner leaves a single active owner, which resolves.
  await service.archiveWorkspaceAsync('ws-B')
  assert.equal(service.workspaceResolveByPath(path)?.id, 'ws-A', 'Should resolve to Workspace A after B is archived')

  await service.archiveWorkspaceAsync('ws-A')
  assert.equal(service.workspaceResolveByPath(path), null, 'Should return null when all matching workspaces are archived')

  await db.close()
})

test('workspaceResolveByPath prefers the primary owner over a newer workspace listing the path as auxiliary', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, partialServiceOptions({ namespace: 'work' }))
  const path = `${macHome}/project`

  await service.upsertWorkspaceAsync({ id: 'ws-primary', title: 'Primary owner', paths: [path] })
  await new Promise(r => setTimeout(r, 10))
  await service.upsertWorkspaceAsync({ id: 'ws-aux', title: 'Auxiliary user', paths: [`${macHome}/other`, path] })

  assert.equal(service.workspaceResolveByPath(path)?.id, 'ws-primary')
  assert.deepEqual(await service.workspaceResolutionByPathAsync(path), { workspaceId: 'ws-primary' })

  await db.close()
})

test('getWorkspacesByPath filters out archived workspaces', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, partialServiceOptions({ namespace: 'work' }))

  const path = `${macHome}/project`
  
  await service.upsertWorkspaceAsync({ id: 'ws-active', title: 'Active', paths: [path] })
  await service.upsertWorkspaceAsync({ id: 'ws-archived', title: 'Archived', paths: [path] })
  await service.archiveWorkspaceAsync('ws-archived')

  const workspaces = await service.getWorkspacesByPath(path)
  assert.equal(workspaces.length, 1, 'Should only return 1 active workspace')
  assert.equal(workspaces[0].id, 'ws-active')

  await db.close()
})
