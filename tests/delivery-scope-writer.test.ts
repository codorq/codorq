import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/core/service.js'
import { ReleaseError } from '../src/core/releases.js'
import { buildTestMemoryConfig, createTestMemoryDb } from './support/memory-db.js'

test('central SQLite writer checks scope on creation and every actual ready entry', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-delivery-scope-'))
  const db = await createTestMemoryDb({ dbEngine: 'sqlite' })
  const service = new MemoryService(db, { ...buildTestMemoryConfig(), dataDir,
    schedulerDisabled: true, startupSweepsDisabled: true, backgroundTimersDisabled: true })
  const workspaceId = 'delivery-scope-writer'
  const listId = `work::workspace-${workspaceId}`
  const metadata = { workspaceId, acceptanceCriteria: ['scope is explicit'], testPlan: ['review scope'], requiredRoles: ['dev'], executionReady: true }
  const scopeMismatch = (error: unknown) => error instanceof ReleaseError && error.code === 'scope_mismatch'
  try {
    await service.upsertWorkspaceAsync({ id: workspaceId, title: 'Scope fixture', paths: [dataDir] })
    const release = await service.createReleaseAsync({ workspaceId, name: '0.5' })
    const legacyReady = await service.createTaskAsync({ listId, title: 'Existing implicit Backlog work', status: 'ready', metadata })
    assert.equal(legacyReady.metadata?.releaseIntent, undefined)
    await service.updateReleaseAsync({ releaseId: release.id, expectedRevision: release.revision, state: 'active' })
    const parent = await service.createTaskAsync({ listId, title: 'Intentional Backlog parent', metadata, releaseId: null })
    await assert.rejects(service.createTaskAsync({ listId, title: 'Wrong child', status: 'ready', releaseId: release.id,
      metadata: { ...metadata, parentTaskId: parent.id } }), scopeMismatch)
    await assert.rejects(service.createTaskAsync({ listId, title: 'Implicit child', status: 'ready',
      metadata: { ...metadata, parentTaskId: parent.id } }), scopeMismatch)
    const intentional = await service.createTaskAsync({ listId, title: 'Explicit child', status: 'ready',
      metadata: { ...metadata, parentTaskId: parent.id, releaseIntent: { releaseId: null, reason: 'Consolidation outside active release.' } } })
    assert.equal(intentional.releaseId, null)
    assert.deepEqual(intentional.metadata?.releaseIntent, { releaseId: null, reason: 'Consolidation outside active release.' })
    const draft = await service.createTaskAsync({ listId, title: 'Draft child', metadata: { ...metadata, parentTaskId: parent.id } })
    await assert.rejects(service.updateTaskAsync({ id: draft.id, status: 'ready' }), scopeMismatch)
    assert.equal((await service.getTaskByIdAsync(draft.id))?.status, 'draft')
    const promoted = await service.updateTaskAsync({ id: draft.id, status: 'ready',
      metadata: { releaseIntent: { releaseId: null, reason: 'Explicitly retained in Backlog.' } } })
    assert.equal(promoted.status, 'ready')
    const activeRoot = await service.createTaskAsync({ listId, title: 'Active root', releaseId: release.id, metadata })
    const activeChild = await service.createTaskAsync({ listId, title: 'Active child', status: 'ready',
      metadata: { ...metadata, parentTaskId: activeRoot.id } })
    assert.equal(activeChild.releaseId, release.id)

    // Initial blocked/review/QA creation was already unsupported; do not widen those stages.
    for (const status of ['blocked', 'ready_for_review', 'ready_for_qa'] as const) {
      await assert.rejects(service.createTaskAsync({ listId, title: `Unsupported initial ${status}`, status, metadata }), /Invalid initial task status/)
    }
    for (const mode of ['sync', 'async'] as const) {
      const write = async (input: unknown) => mode === 'sync' ? service.updateTask(input) : service.updateTaskAsync(input)
      // Activating a release does not retroactively gate unchanged legacy ready work.
      const unchanged = await write({ id: legacyReady.id, status: 'ready', metadata: { handoff: `Existing ready ${mode}.` } })
      assert.equal(unchanged.status, 'ready')
      assert.equal(unchanged.metadata?.releaseIntent, undefined)
      const returning = await service.createTaskAsync({ listId, title: `Returning ${mode} child`, status: 'ready',
        metadata: { ...metadata, parentTaskId: activeRoot.id } })
      assert.equal(returning.metadata?.releaseIntent, undefined)
      await write({ id: returning.id, status: 'blocked' })
      // A blocked item may be reorganized without making it executable. Its next ready entry
      // must verify the newly inherited Backlog intent even when the parent now stays unchanged.
      const moved = await write({ id: returning.id, metadata: { parentTaskId: parent.id } })
      assert.equal(moved.status, 'blocked')
      assert.equal(moved.releaseId, null)
      await assert.rejects(write({ id: returning.id, status: 'ready' }), scopeMismatch)
      assert.equal((await service.getTaskByIdAsync(returning.id))?.status, 'blocked')
      const resumed = await write({ id: returning.id, status: 'ready',
        metadata: { releaseIntent: { releaseId: null, reason: 'Resume explicitly retained Backlog work.' } } })
      assert.equal(resumed.status, 'ready')
      assert.equal(resumed.releaseId, null)
      // An explicitly resumed task also remains ready on same-state metadata updates.
      assert.equal((await write({ id: returning.id, status: 'ready', metadata: { handoff: 'Same ready state.' } })).status, 'ready')
    }
  } finally {
    await db.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})
