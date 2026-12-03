process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { partialServiceOptions } from './support/service-options.js'

test('PostgreSQL workspace resolution verifies primary root, literal boundaries, nested path, namespace and archived refusal', async () => {
  const db = await createTestMemoryDb({ dbEngine: 'postgres', postgres: { host: 'localhost', port: 5432, database: 'codorq-test', user: process.env.CODORQ_PG_USER, ssl: false } })
  const service = new MemoryService(db, partialServiceOptions({ namespace: 'work' }))
  const foreign = new MemoryService(db, partialServiceOptions({ namespace: 'foreign' }))
  try {
    await service.upsertWorkspaceAsync({ id: 'pg-root', title: 'Root', paths: ['/fixture/orb2/subrepo'], primaryPath: '/fixture/orb2/' })
    await service.upsertWorkspaceAsync({ id: 'pg-nested', title: 'Nested', paths: ['/fixture/orb2/subrepo'] })
    await service.upsertWorkspaceAsync({ id: 'pg-literal', title: 'Literal', paths: ['/fixture/percent%_path'] })
    await foreign.upsertWorkspaceAsync({ id: 'pg-foreign', title: 'Foreign', namespace: 'foreign', paths: ['/fixture/orb2/subrepo/deep'] })
    assert.equal((await service.workspaceResolveByPathAsync('/fixture/orb2'))?.id, 'pg-root')
    assert.equal((await service.workspaceResolveByPathAsync('/fixture/orb2/'))?.id, 'pg-root')
    assert.equal((await service.workspaceResolveByPathAsync('/fixture/orb2/subrepo/deep/file'))?.id, 'pg-nested')
    assert.equal(await service.workspaceResolveByPathAsync('/fixture/orb2-other'), null)
    assert.equal(await service.workspaceResolveByPathAsync('/fixture/percentXXpath'), null)
    assert.equal((await service.workspaceResolveByPathAsync('/fixture/percent%_path/file'))?.id, 'pg-literal')
    // Task 86c67ae1: a shared auxiliary repo stays with the workspace whose primary tree holds it,
    // whichever record was written last, and equal unowned claims are reported as ambiguous.
    await service.upsertWorkspaceAsync({ id: 'pg-owner', title: 'Owner', primaryPath: '/fixture/own', paths: ['/fixture/own/shared'] })
    await service.upsertWorkspaceAsync({ id: 'pg-guest', title: 'Guest', primaryPath: '/fixture/guest', paths: ['/fixture/guest', '/fixture/own/shared'] })
    assert.equal((await service.workspaceResolveByPathAsync('/fixture/own/shared/x'))?.id, 'pg-owner')
    await service.upsertWorkspaceAsync({ id: 'pg-owner', title: 'Owner touched', primaryPath: '/fixture/own', paths: ['/fixture/own/shared'] })
    await service.upsertWorkspaceAsync({ id: 'pg-guest', title: 'Guest touched', primaryPath: '/fixture/guest', paths: ['/fixture/guest', '/fixture/own/shared'] })
    assert.equal((await service.workspaceResolveByPathAsync('/fixture/own/shared/x'))?.id, 'pg-owner')
    await service.upsertWorkspaceAsync({ id: 'pg-dup-a', title: 'A', paths: ['/fixture/dup'] })
    await service.upsertWorkspaceAsync({ id: 'pg-dup-b', title: 'B', paths: ['/fixture/dup'] })
    assert.equal(await service.workspaceResolveByPathAsync('/fixture/dup/x'), null)
    assert.deepEqual(await service.workspaceResolutionByPathAsync('/fixture/dup'), { workspaceId: null, ambiguousWorkspaceIds: ['pg-dup-a', 'pg-dup-b'] })
    await service.archiveWorkspaceAsync('pg-root')
    assert.equal(await service.workspaceResolveByPathAsync('/fixture/orb2'), null)
  } finally { await service.close() }
})
