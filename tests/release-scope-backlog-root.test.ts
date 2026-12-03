import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/core/service.js'
import { ReleaseError } from '../src/core/releases.js'
import { buildTestMemoryConfig, createTestMemoryDb } from './support/memory-db.js'

// Task 2717fe28 (lead decision f265ba43): an active release does not make an unscoped root task
// belong to it. The root stays in Backlog and moves normally later; only inherited membership that
// would silently land outside the active release keeps the scope_mismatch gate.

const scopeMismatch = (error: unknown) => error instanceof ReleaseError && error.code === 'scope_mismatch'

async function fixture() {
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-backlog-root-'))
  const db = await createTestMemoryDb({ dbEngine: 'sqlite' })
  const service = new MemoryService(db, { ...buildTestMemoryConfig(), dataDir,
    schedulerDisabled: true, startupSweepsDisabled: true, backgroundTimersDisabled: true })
  const workspaceId = 'backlog-root-scope'
  const listId = `work::workspace-${workspaceId}`
  const metadata = { workspaceId, acceptanceCriteria: ['scope stays truthful'], testPlan: ['regression'], requiredRoles: ['dev'], executionReady: true }
  await service.upsertWorkspaceAsync({ id: workspaceId, title: 'Backlog root fixture', paths: [dataDir] })
  const created = await service.createReleaseAsync({ workspaceId, name: '1.0' })
  const release = await service.updateReleaseAsync({ releaseId: created.id, expectedRevision: created.revision, state: 'active' })
  const close = async () => { await db.close(); rmSync(dataDir, { recursive: true, force: true }) }
  return { service, workspaceId, listId, metadata, release, close }
}

for (const mode of ['sync', 'async'] as const) {
  test(`${mode}: an unscoped ready root stays in Backlog while a release is active`, async () => {
    const f = await fixture()
    try {
      const input = { listId: f.listId, title: `Standalone ${mode}`, status: 'ready' as const, metadata: f.metadata }
      const root = mode === 'sync' ? f.service.createTask(input) : await f.service.createTaskAsync(input)
      assert.equal(root.status, 'ready')
      assert.equal(root.releaseId, null, 'the active release is not silently attached')
      assert.equal(root.metadata?.releaseIntent, undefined, 'no hidden declaration is required or invented')
    } finally {
      await f.close()
    }
  })

  test(`${mode}: explicit releaseId null, then an explicit move, then blocked and ready again`, async () => {
    const f = await fixture()
    try {
      const write = async (input: unknown) => mode === 'sync' ? f.service.updateTask(input) : f.service.updateTaskAsync(input)
      const root = await f.service.createTaskAsync({ listId: f.listId, title: `Declared Backlog ${mode}`, status: 'ready', releaseId: null, metadata: f.metadata })
      assert.equal(root.releaseId, null)
      assert.equal((root.metadata?.releaseIntent as { releaseId: unknown }).releaseId, null)

      const moveReceipt = await f.service.moveTasksToReleaseAsync({ workspaceId: f.workspaceId, targetReleaseId: f.release.id,
        items: [{ taskId: root.id, expectedUpdatedAt: root.updatedAt }] })
      assert.deepEqual(moveReceipt.moved.map((row) => row.taskId), [root.id])
      const moved = await f.service.getTaskByIdAsync(root.id)
      assert.equal(moved?.releaseId, f.release.id)
      assert.equal((moved?.metadata?.releaseIntent as { releaseId: unknown }).releaseId, f.release.id,
        'the explicit move supersedes the stale Backlog declaration')

      assert.equal((await write({ id: root.id, status: 'blocked' })).status, 'blocked')
      const resumed = await write({ id: root.id, status: 'ready' })
      assert.equal(resumed.status, 'ready')
      assert.equal(resumed.releaseId, f.release.id)
    } finally {
      await f.close()
    }
  })

  test(`${mode}: an undeclared root in a future release still needs a declaration to re-enter ready`, async () => {
    const f = await fixture()
    try {
      const write = async (input: unknown) => mode === 'sync' ? f.service.updateTask(input) : f.service.updateTaskAsync(input)
      const later = await f.service.createReleaseAsync({ workspaceId: f.workspaceId, name: '2.0' })
      const root = await f.service.createTaskAsync({ listId: f.listId, title: `Future root ${mode}`, status: 'ready', metadata: f.metadata })
      assert.equal(root.metadata?.releaseIntent, undefined)
      await f.service.moveTasksToReleaseAsync({ workspaceId: f.workspaceId, targetReleaseId: later.id,
        items: [{ taskId: root.id, expectedUpdatedAt: root.updatedAt }] })
      assert.equal((await write({ id: root.id, status: 'blocked' })).status, 'blocked')
      if (mode === 'sync') assert.throws(() => f.service.updateTask({ id: root.id, status: 'ready' }), scopeMismatch)
      else await assert.rejects(f.service.updateTaskAsync({ id: root.id, status: 'ready' }), scopeMismatch)
      assert.equal((await f.service.getTaskByIdAsync(root.id))?.status, 'blocked')
      const declared = await write({ id: root.id, status: 'ready',
        metadata: { releaseIntent: { releaseId: later.id, reason: 'Pulled into future scope deliberately.' } } })
      assert.equal(declared.status, 'ready')
      assert.equal(declared.releaseId, later.id)
    } finally {
      await f.close()
    }
  })

  test(`${mode}: an implicit child of a Backlog parent still cannot become ready silently`, async () => {
    const f = await fixture()
    try {
      const parent = await f.service.createTaskAsync({ listId: f.listId, title: 'Backlog parent', metadata: f.metadata })
      const input = { listId: f.listId, title: `Implicit child ${mode}`, status: 'ready' as const, metadata: { ...f.metadata, parentTaskId: parent.id } }
      if (mode === 'sync') assert.throws(() => f.service.createTask(input), scopeMismatch)
      else await assert.rejects(f.service.createTaskAsync(input), scopeMismatch)
    } finally {
      await f.close()
    }
  })
}
