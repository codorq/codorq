import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createTestMemoryDb } from './support/memory-db.js'
import {
  archiveWorkspace,
  archiveWorkspaceAsync,
  findWorkspaceAsync,
  getWorkspaceById,
  getWorkspaceByIdAsync,
  getWorkspacesByPath,
  listWorkspaces,
  listWorkspacesAsync,
  restoreWorkspace,
  restoreWorkspaceAsync,
  setWorkspaceStatusAsync,
  toWorkspaceRecord,
  toWorkspaceRecordAsync,
  updateWorkspaceSettingsAsync,
  upsertWorkspace,
  upsertWorkspaceAsync,
  workspaceImpactSummary,
  workspaceImpactSummaryAsync,
  rankWorkspacePathMatches,
  workspaceResolutionByPath,
  workspaceResolutionByPathAsync,
  workspaceResolveByPath,
  workspaceResolveByPathAsync,
  type WorkspacesDeps,
  type WorkspaceRow
} from '../src/core/workspaces.js'

async function setup() {
  const db = await createTestMemoryDb()
  const adapter = db.getAdapter()
  const events: Array<{ type: string; workspaceId: string | undefined; payload: Record<string, unknown> }> = []
  const invalidations: Array<string | undefined> = []
  const logs: Array<{ action: string; entity: string; entityId?: string; actorAgent?: string; metadata?: Record<string, unknown> }> = []
  const warnings: Array<{ component: string; event: string; metadata?: Record<string, unknown> }> = []
  const deps: WorkspacesDeps = {
    adapter,
    namespace: 'work',
    runtimeLogger: {
      warn: (component, event, metadata) => warnings.push({ component, event, metadata })
    },
    withNamespace: (metadata, namespace) => ({ ...(metadata || {}), namespace }),
    invalidateCaches: (workspaceId) => invalidations.push(workspaceId),
    publishLiveEvent: (type, workspaceId, payload) => events.push({ type, workspaceId, payload }),
    logEvent: (event) => logs.push(event)
  }
  return { db, deps, events, invalidations, logs, warnings }
}

test('workspace CRUD delegates preserve upsert, list, resolve, find, settings, and status behavior', async () => {
  const { deps, events, invalidations, logs } = await setup()

  const first = upsertWorkspace(deps, {
    id: 'ws1',
    title: 'Workspace One',
    paths: ['/repo', '/repo/app'],
    primaryPath: '/repo/app',
    metadata: { owner: 'ops' }
  })
  assert.equal(first.id, 'ws1')
  assert.equal(first.namespace, 'work')
  assert.deepEqual(first.paths, ['/repo', '/repo/app'])
  assert.deepEqual(first.metadata, { owner: 'ops', namespace: 'work' })

  const second = await upsertWorkspaceAsync(deps, {
    id: 'ws2',
    title: 'Workspace Two',
    paths: ['/repo/tools']
  })
  assert.equal(second.id, 'ws2')

  assert.deepEqual(new Set(listWorkspaces(deps).map((workspace) => workspace.id)), new Set(['ws1', 'ws2']))
  assert.deepEqual(new Set((await listWorkspacesAsync(deps)).map((workspace) => workspace.id)), new Set(['ws1', 'ws2']))
  assert.equal(workspaceResolveByPath(deps, '/repo/app/src')?.id, 'ws1')
  assert.equal((await workspaceResolveByPathAsync(deps, '/repo/tools/bin'))?.id, 'ws2')
  assert.equal((await findWorkspaceAsync(deps, 'ws2'))?.title, 'Workspace Two')
  assert.equal(getWorkspaceById(deps, 'ws1')?.primaryPath, '/repo/app')
  assert.equal((await getWorkspaceByIdAsync(deps, 'ws1'))?.primaryPath, '/repo/app')

  const updated = await updateWorkspaceSettingsAsync(deps, 'ws1', {
    leadWakeIntervalSec: 30,
    workerWakeIntervalSec: 45
  })
  assert.equal(updated.metadata?.owner, 'ops')
  assert.equal(updated.metadata?.leadWakeIntervalSec, 30)
  assert.equal(updated.metadata?.workerWakeIntervalSec, 45)

  const paused = await setWorkspaceStatusAsync(deps, 'ws1', 'paused')
  assert.equal(paused.status, 'paused')
  assert.equal(getWorkspaceById(deps, 'missing'), null)
  assert.equal(events.at(-1)?.type, 'workspace.updated')
  assert.ok(invalidations.includes('ws1'))
  assert.ok(logs.some((event) => event.action === 'update_settings'))
})

test('archive and restore functions enforce status edge cases', async () => {
  const { deps } = await setup()
  upsertWorkspace(deps, { id: 'ws1', title: 'Workspace One', paths: ['/repo'] })

  assert.equal(archiveWorkspace(deps, 'ws1').status, 'archived')
  assert.equal(listWorkspaces(deps).some((workspace) => workspace.id === 'ws1'), false)
  assert.equal(listWorkspaces(deps, { includeArchived: true }).some((workspace) => workspace.id === 'ws1'), true)
  assert.throws(() => archiveWorkspace(deps, 'ws1'), /already archived/)

  assert.equal((await restoreWorkspaceAsync(deps, 'ws1')).status, 'active')
  assert.equal((await archiveWorkspaceAsync(deps, 'ws1')).status, 'archived')
  assert.equal(restoreWorkspace(deps, 'ws1').status, 'active')
  assert.throws(() => restoreWorkspace(deps, 'ws1'), /not archived/)
})

test('workspace path lookup and impact summary count active workspace rows only', async () => {
  const { db, deps } = await setup()
  const sqlite = db.raw()
  const now = new Date().toISOString()

  upsertWorkspace(deps, { id: 'parent', title: 'Parent', paths: ['/repo'] })
  upsertWorkspace(deps, { id: 'child', title: 'Child', paths: ['/repo/app'] })
  upsertWorkspace(deps, { id: 'archived-child', title: 'Archived Child', paths: ['/repo/app/archive'] })
  archiveWorkspace(deps, 'archived-child')

  assert.deepEqual(
    new Set((await getWorkspacesByPath(deps, '/repo/app/src')).map((workspace) => workspace.id)),
    new Set(['parent', 'child'])
  )

  sqlite.prepare('INSERT INTO task_lists (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)').run(
    'work::workspace-parent',
    'Parent List',
    now,
    now
  )
  sqlite.prepare('INSERT INTO tasks (id, list_id, title, status, metadata_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    'task1',
    'work::workspace-parent',
    'Task 1',
    'done',
    JSON.stringify({ workspaceId: 'parent' }),
    now,
    now
  )
  sqlite.prepare(`
    INSERT INTO review_findings (
      id, workspace_id, task_id, author_agent_id, severity, category, title, detail, status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run('finding1', 'parent', 'task1', 'agent1', 'low', 'docs', 'Finding', 'Detail', 'open', now, now)
  sqlite.prepare(`
    INSERT INTO qa_results (
      id, workspace_id, task_id, agent_id, outcome, executed_checks_json, failing_checks_json, notes, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run('qa1', 'parent', 'task1', 'agent1', 'pass', '["focused"]', null, null, now)
  sqlite.prepare(`
    INSERT INTO agent_instances (id, workspace_id, family, display_name, role_json, status, registered_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run('agent1', 'parent', 'codex', 'Agent One', '["dev"]', 'active', now, now)

  assert.deepEqual(workspaceImpactSummary(deps, 'parent'), {
    tasks: 1,
    findings: 1,
    qaResults: 1,
    agents: 1
  })
  assert.deepEqual(await workspaceImpactSummaryAsync(deps, 'parent'), {
    tasks: 1,
    findings: 1,
    qaResults: 1,
    agents: 1
  })
})

test('workspace row mappers tolerate rows without paths or optional fields', async () => {
  const { db, deps } = await setup()
  const now = new Date().toISOString()
  db.raw().prepare(`
    INSERT INTO workspaces (id, title, namespace, primary_path, status, lead_agent_id, lead_state, created_at, updated_at, metadata_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run('direct', 'Direct', 'work', null, 'active', null, 'missing', now, now, null)

  const row: WorkspaceRow = {
    id: 'direct',
    title: 'Direct',
    namespace: 'work',
    primaryPath: null,
    status: 'active',
    leadAgentId: null,
    leadState: 'missing',
    createdAt: now,
    updatedAt: now,
    metadataJson: null
  }

  assert.deepEqual(toWorkspaceRecord(deps, row)?.paths, [])
  assert.deepEqual((await toWorkspaceRecordAsync(deps, row))?.paths, [])
  assert.equal(toWorkspaceRecord(deps, row)?.primaryPath, undefined)
  assert.equal(toWorkspaceRecord(deps, row)?.metadata, undefined)
})

test('workspace resolution includes primary roots with literal path boundaries and namespace scope', async () => {
  const { db, deps } = await setup()
  try {
    await upsertWorkspaceAsync(deps, { id: 'primary-root', title: 'Root', paths: ['/repo/percent%_name/subrepo'], primaryPath: '/repo/percent%_name/' })
    await upsertWorkspaceAsync(deps, { id: 'nested-root', title: 'Nested', paths: ['/repo/percent%_name/subrepo'], primaryPath: '/repo/percent%_name/subrepo' })
    await upsertWorkspaceAsync({ ...deps, namespace: 'foreign' }, { id: 'foreign-root', title: 'Foreign', namespace: 'foreign', paths: ['/repo/percent%_name/subrepo/deep'] })
    for (const resolve of [workspaceResolveByPath, workspaceResolveByPathAsync]) {
      assert.equal((await resolve(deps, '/repo/percent%_name'))?.id, 'primary-root')
      assert.equal((await resolve(deps, '/repo/percent%_name/'))?.id, 'primary-root')
      assert.equal((await resolve(deps, '/repo/percent%_name/subrepo/deep/file'))?.id, 'nested-root')
      assert.equal(await resolve(deps, '/repo/percentZZname/subrepo'), null)
      assert.equal(await resolve(deps, '/repo/percent%_name-other'), null)
    }
    await archiveWorkspaceAsync(deps, 'primary-root')
    assert.equal(await workspaceResolveByPathAsync(deps, '/repo/percent%_name'), null)
  } finally { await db.close() }
})

// Task 86c67ae1: overlapping repository paths. The topology mirrors live records: a cross-repo
// workspace (shop-de) lists ORB1's catalog and ORB2's shared-infra as auxiliary paths, ORB2 owns
// its tree as primary path and lists shared-infra too, and commerce owns the parent tree.
const OVERLAP = [
  { id: 'orb2', primaryPath: '/w/orb2', paths: ['/w/orb2/storefront-web-v2', '/w/orb2/shared-infra'] },
  { id: 'shop-de', primaryPath: '/w/commerce/checkout', paths: ['/w/commerce/checkout-ui', '/w/commerce/checkout', '/w/orb1/catalog', '/w/orb2/shared-infra'] },
  { id: 'commerce', primaryPath: '/w/commerce', paths: ['/w/commerce'] }
]

function overlapMatches(target: string, workspaces = OVERLAP) {
  const contains = (root: string) => target === root || target.startsWith(`${root}/`)
  return workspaces.flatMap(ws => [...new Set([ws.primaryPath, ...ws.paths])]
    .filter(contains).map(path => ({ workspaceId: ws.id, path, primaryPath: ws.primaryPath })))
}

test('overlapping paths resolve by specificity, then primary ownership, never by record recency', () => {
  const resolve = (target: string, workspaces = OVERLAP) => rankWorkspacePathMatches(target, overlapMatches(target, workspaces))
  assert.deepEqual(resolve('/w/orb1/catalog/src'), { workspaceId: 'shop-de' }, 'the only workspace enrolling ORB1 catalog')
  assert.deepEqual(resolve('/w/orb2/shared-infra/lib'), { workspaceId: 'orb2' }, 'a shared auxiliary repo stays with the workspace whose primary tree holds it')
  assert.deepEqual(resolve('/w/commerce/checkout-ui'), { workspaceId: 'shop-de' }, 'an explicit enrollment beats a broader primary tree')
  assert.deepEqual(resolve('/w/commerce/checkout'), { workspaceId: 'shop-de' }, 'the nested primary wins over the parent primary')
  assert.deepEqual(resolve('/w/commerce/other'), { workspaceId: 'commerce' })
  assert.equal(resolve('/w/elsewhere'), null)

  // A future ORB1 workspace owning /w/orb1 does not silently take catalog from the more specific
  // enrollment; once it lists catalog too, its primary ownership decides.
  const orb1 = { id: 'orb1', primaryPath: '/w/orb1', paths: ['/w/orb1'] }
  assert.deepEqual(resolve('/w/orb1/catalog', [...OVERLAP, orb1]), { workspaceId: 'shop-de' })
  assert.deepEqual(resolve('/w/orb1/catalog', [...OVERLAP, { ...orb1, paths: ['/w/orb1', '/w/orb1/catalog'] }]), { workspaceId: 'orb1' })
  assert.deepEqual(resolve('/w/orb1/other', [...OVERLAP, orb1]), { workspaceId: 'orb1' })

  // Equal claims with no owner among them are reported, not guessed.
  const demos = ['release-demo', 'second-demo', 'empty-demo'].map(id => ({ id, primaryPath: '/tmp/qa', paths: ['/tmp/qa'] }))
  assert.deepEqual(resolve('/tmp/qa/x', demos), { workspaceId: null, ambiguousWorkspaceIds: ['empty-demo', 'release-demo', 'second-demo'] })
  const twoAux = [
    { id: 'a', primaryPath: '/x/a', paths: ['/x/a', '/shared/repo'] },
    { id: 'b', primaryPath: '/y/b', paths: ['/y/b', '/shared/repo'] }
  ]
  assert.deepEqual(resolve('/shared/repo', twoAux), { workspaceId: null, ambiguousWorkspaceIds: ['a', 'b'] })
})

test('stored overlaps resolve the same way whichever workspace was written last', async () => {
  const { db, deps } = await setup()
  try {
    for (const ws of OVERLAP) await upsertWorkspaceAsync(deps, { id: ws.id, title: ws.id, primaryPath: ws.primaryPath, paths: ws.paths })
    for (const last of ['orb2', 'shop-de']) {
      const ws = OVERLAP.find(entry => entry.id === last)!
      await upsertWorkspaceAsync(deps, { id: ws.id, title: `${ws.id} touched`, primaryPath: ws.primaryPath, paths: ws.paths })
      for (const resolve of [workspaceResolveByPath, workspaceResolveByPathAsync]) {
        assert.equal((await resolve(deps, '/w/orb2/shared-infra'))?.id, 'orb2', `after touching ${last}`)
        assert.equal((await resolve(deps, '/w/orb1/catalog'))?.id, 'shop-de', `after touching ${last}`)
      }
    }
    await upsertWorkspaceAsync(deps, { id: 'dup-a', title: 'A', paths: ['/tmp/qa'] })
    await upsertWorkspaceAsync(deps, { id: 'dup-b', title: 'B', paths: ['/tmp/qa'] })
    assert.equal(workspaceResolveByPath(deps, '/tmp/qa'), null)
    assert.deepEqual(workspaceResolutionByPath(deps, '/tmp/qa/'), { workspaceId: null, ambiguousWorkspaceIds: ['dup-a', 'dup-b'] })
    assert.deepEqual(await workspaceResolutionByPathAsync(deps, '/tmp/qa/sub'), { workspaceId: null, ambiguousWorkspaceIds: ['dup-a', 'dup-b'] })
    await archiveWorkspaceAsync(deps, 'dup-b')
    assert.equal((await workspaceResolveByPathAsync(deps, '/tmp/qa'))?.id, 'dup-a', 'an archived claimant no longer competes')
  } finally { await db.close() }
})
