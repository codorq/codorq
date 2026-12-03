import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { MemoryService } from '../src/core/service.js'
import { selectWorkspaceBriefSummary } from '../src/core/brief-queue-policy.js'
import type { TaskGraphNode } from '../src/core/task-record-types.js'
import { listMarkdownMemoryDocs } from '../src/memory/files.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { testFixturePath } from './support/fixture-paths.js'

async function createTestContext(testId: string) {
  const dataDir = testFixturePath(`prefs-${testId}`)
  const memoryDir = join(dataDir, 'memory')
  const longTermMemoryPath = join(dataDir, 'MEMORY.md')

  rmSync(dataDir, { recursive: true, force: true })
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(memoryDir, { recursive: true })

  const db = await createTestMemoryDb()
  const service = new MemoryService(db)

  return { dataDir, memoryDir, longTermMemoryPath, db, service }
}

test('preferences are surfaced in workspace bootstrap and briefs', async () => {
  const { dataDir, memoryDir, longTermMemoryPath, db, service } = await createTestContext('public-surfacing')
  try {
    const t1 = '2026-04-14T10:00:00.000Z'
    const t2 = '2026-04-14T11:00:00.000Z'

    // Create a multi-entry preferences file
    const content = [
      `## ${t1}`,
      `- scope=preferences | key=coding_style`,
      `- note: Prefer functional programming with pure functions.`,
      '',
      `## ${t2}`,
      `- scope=preferences | key=naming_convention`,
      `- note: Use descriptive variable names in all languages.`
    ].join('\n')

    mkdirSync(join(memoryDir, 'global'), { recursive: true }); writeFileSync(join(memoryDir, 'global', 'index.md'), content, 'utf-8');

    // 1. Sync
    await service.syncMarkdownDocs(listMarkdownMemoryDocs(dataDir, memoryDir, longTermMemoryPath))

    // 2. Register workspace and agent
    service.upsertWorkspace({ id: 'ws1', title: 'Test Workspace', paths: ['/tmp/test'] })
    const agent = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'antigravity',
      roles: ['dev']
    })

    // 3. Verify via Workspace Bootstrap (Public API)
    const bootstrap = await service.workspaceBootstrap('ws1', agent.id)
    assert.ok(bootstrap)
    assert.ok(bootstrap.preferences)
    assert.ok(bootstrap.preferences.length >= 2, 'Should surface at least 2 preferences')
    
    const keys = bootstrap.preferences.map(p => p.key)
    assert.ok(keys.includes('coding_style'))
    assert.ok(keys.includes('naming_convention'))

    // 4. Verify via Workspace Brief (Public API)
    const brief = await service.workspaceBrief('ws1')
    assert.ok(brief)
    assert.ok(brief.text.includes('coding_style:'), 'Should include label for coding_style')
    assert.ok(brief.text.includes('Prefer functional programming'), 'Should include value for coding_style')

  } finally {
    await db.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('preferences win by recency (latest wins for same key)', async () => {
  const { dataDir, memoryDir, longTermMemoryPath, db, service } = await createTestContext('public-recency')
  try {
    // 1. Create conflicting preferences with explicit ISO timestamps in headers
    const older = '2026-04-14T10:00:00.000Z'
    const newer = '2026-04-14T11:00:00.000Z'

    const content = [
      `## ${older}`,
      `- scope=preferences | key=style`,
      `- note: Style A`,
      '',
      `## ${newer}`,
      `- scope=preferences | key=style`,
      `- note: Style B`
    ].join('\n')

    mkdirSync(join(memoryDir, 'global'), { recursive: true }); writeFileSync(join(memoryDir, 'global', 'index.md'), content, 'utf-8');

    // 2. Sync
    await service.syncMarkdownDocs(listMarkdownMemoryDocs(dataDir, memoryDir, longTermMemoryPath))

    // 3. Verify via Workspace Bootstrap (Public API)
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/test'] })
    const bootstrap = await service.workspaceBootstrap('ws1')
    assert.ok(bootstrap)
    assert.ok(bootstrap.preferences)
    
    const stylePrefs = bootstrap.preferences.filter(p => p.key === 'style')
    // Verification of deduplication: only the newer record should remain.
    assert.equal(stylePrefs.length, 1, 'Key "style" should be deduplicated to a single record')
    assert.ok(stylePrefs[0].snippet.includes('Style B'), 'Newer "Style B" should win')
    assert.ok(!stylePrefs[0].snippet.includes('Style A'), 'Older "Style A" should be removed')

  } finally {
    await db.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('progressive disclosure in workspace briefs', async () => {
  const { dataDir, memoryDir, longTermMemoryPath, db, service } = await createTestContext('progressive')
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    const listId = 'work::workspace-ws1'
    service.upsertTaskList({ id: listId, title: 'Tasks' })
    const summary = service.createTask({
      listId,
      title: 'Summary',
      status: 'ready',
      metadata: {
        workspaceId: 'ws1', isSummaryTask: true, phase: 'execution', planStatus: 'approved', executionReady: true,
        acceptanceCriteria: ['Publish the summary'], testPlan: ['Inspect the summary'], requiredRoles: ['dev']
      }
    })

    // 1. Create a VERY long living brief
    const longText = 'A'.repeat(500)
    service.updateSummaryTaskBrief({ summaryTaskId: summary.id, livingBrief: longText })

    // 2. Create a VERY long preference
    const longPref = 'B'.repeat(200)
    const t1 = new Date().toISOString()
    const content = [
      `## ${t1}`,
      '- scope=preferences | key=long_pref',
      `- note: ${longPref}`
    ].join('\n')
    mkdirSync(join(memoryDir, 'global'), { recursive: true }); writeFileSync(join(memoryDir, 'global', 'index.md'), content, 'utf-8');
    await service.syncMarkdownDocs(listMarkdownMemoryDocs(dataDir, memoryDir, longTermMemoryPath))

    // 3. Verify brief shows clipped metadata
    const brief = await service.workspaceBrief('ws1')
    assert.ok(brief)
    assert.equal(brief.livingBriefSummaryTaskId, summary.id)
    
    // Living brief should be truncated (limit 300)
    assert.ok(brief.livingBriefClipped)
    assert.equal(brief.livingBriefClipped.truncated, true)
    assert.equal(brief.livingBriefClipped.originalLength, 500)
    assert.equal(brief.livingBriefClipped.fetchRef, summary.id)
    assert.ok(brief.livingBriefClipped.text.length <= 300)

    // Preferences should be truncated (limit 120)
    assert.ok(brief.preferencesClipped)
    const pClipped = brief.preferencesClipped.find(p => p.text.includes('BBBB'))
    assert.ok(pClipped)
    assert.equal(pClipped.truncated, true)
    assert.equal(pClipped.originalLength > 120, true)
    assert.ok(pClipped.fetchRef, 'Should have path as fetchRef')

  } finally {
    await db.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('workspace brief source rejects parked and historical work even at higher priority', () => {
  const root = (overrides: Partial<TaskGraphNode>): TaskGraphNode => ({
    id: 'current', listId: 'work::workspace-test', title: 'Current release summary', status: 'draft',
    priority: 2, complexity: 2, createdAt: '2026-11-21T12:00:00Z', updatedAt: '2026-11-21T12:00:00Z',
    dependsOn: [], blockedBy: [], isReady: false, releaseId: 'current-release', releaseState: 'active',
    metadata: { isSummaryTask: true, executionReady: true, backlogDecision: { outcome: 'held' } },
    ...overrides
  })
  const current = root({})
  const parked = root({
    id: 'parked', title: 'Parked summary', priority: 0, status: 'ready',
    metadata: { isSummaryTask: true, executionReady: true, portfolio: { lane: 'parked' } }
  })
  const historical = root({ id: 'historical', priority: 0, status: 'done', releaseState: 'released' })
  const child = root({ id: 'child', priority: 0, status: 'in_progress', metadata: { summaryTaskId: 'current' } })
  const other = root({ id: 'other', priority: 1, status: 'in_progress', releaseState: 'planned' })

  assert.equal(selectWorkspaceBriefSummary([parked, historical, child, other, current])?.id, current.id)
  assert.equal(selectWorkspaceBriefSummary([parked, historical, child]), undefined)

  const noReleaseExecuting = root({
    id: 'no-release-executing',
    title: 'Backlog summary',
    releaseId: null,
    releaseState: null,
    metadata: { isSummaryTask: true, workflow: 'delivery', planStatus: 'approved', executionReady: true }
  })
  const noReleaseChild = root({
    id: 'no-release-child',
    priority: 0,
    status: 'in_progress',
    releaseId: null,
    releaseState: null,
    metadata: { summaryTaskId: noReleaseExecuting.id }
  })
  const noReleaseParked = root({
    id: 'no-release-parked',
    priority: 0,
    releaseId: null,
    releaseState: null,
    metadata: { isSummaryTask: true, workflow: 'delivery', planStatus: 'approved', executionReady: true, portfolio: { lane: 'parked' } }
  })
  const noReleaseHeld = root({
    id: 'no-release-held',
    priority: 0,
    releaseId: null,
    releaseState: null,
    releaseExecution: 'hold',
    metadata: { isSummaryTask: true, workflow: 'delivery', planStatus: 'approved', executionReady: true }
  })
  const noReleaseIdle = root({
    id: 'no-release-idle',
    priority: 0,
    releaseId: null,
    releaseState: null,
    metadata: { isSummaryTask: true, workflow: 'delivery', planStatus: 'approved', executionReady: true }
  })

  assert.equal(selectWorkspaceBriefSummary([noReleaseParked, noReleaseHeld, historical, noReleaseChild, noReleaseExecuting])?.id, noReleaseExecuting.id)
  assert.equal(selectWorkspaceBriefSummary([noReleaseIdle]), undefined)
  assert.equal(selectWorkspaceBriefSummary([noReleaseChild]), undefined)
})

test('workspace brief caching and invalidation', async () => {
  const { dataDir, db, service } = await createTestContext('caching')
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    const listId = 'work::workspace-ws1'
    
    // 1. Initial brief
    const b1 = await service.workspaceBrief('ws1')
    assert.ok(b1)
    
    // 2. Subsequent call should be fast/cached (we can't easily measure speed here, but we verify consistency)
    const b2 = await service.workspaceBrief('ws1')
    assert.equal(b2, b1, 'Should return exactly same object from cache')

    // 3. Mutate data (create an active summary task)
    service.createTask({
      listId,
      title: 'New Task',
      status: 'ready',
      metadata: {
        workspaceId: 'ws1',
        isSummaryTask: true,
        phase: 'execution',
        planStatus: 'approved',
        executionReady: true,
        acceptanceCriteria: ['Verify cache invalidation'],
        testPlan: ['Read updated workspace brief'],
        requiredRoles: ['dev']
      }
    })

    // 4. Verify cache invalidated
    const b3 = await service.workspaceBrief('ws1')
    assert.ok(b3)
    assert.notEqual(b3, b1, 'Should return a new object after invalidation')
    assert.ok(b3.text.includes('New Task'))

  } finally {
    await db.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})
