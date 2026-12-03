import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createMemoryEventLogger } from '../src/memory/events.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { appendFileSync, existsSync, rmSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MEMORY_SCOPES } from '../src/memory/scopes.js'
import { listMarkdownMemoryDocs, ensureMemoryFiles, appendDailyMemoryEntry } from '../src/memory/files.js'

async function setup() {
  const db = await createTestMemoryDb()
  const dataDir = join(tmpdir(), `codorq-test-${Date.now()}`)
  if (existsSync(dataDir)) rmSync(dataDir, { recursive: true })
  mkdirSync(dataDir, { recursive: true })
  
  const eventsDir = join(dataDir, 'events')
  const logger = createMemoryEventLogger(eventsDir)
  const service = new MemoryService(db, {
    namespace: 'work',
    dataDir,
    memoryDir: join(dataDir, 'memory'),
    longTermMemoryPath: join(dataDir, 'memory', 'MEMORY.md'),
    eventLogger: logger,
    semantic: { enabled: false }
  } as any)
  return { db, service, dataDir }
}

test('F1: memory scopes global, family, workspace, task exist', () => {
  assert.ok(MEMORY_SCOPES.includes('global'))
  assert.ok(MEMORY_SCOPES.includes('family'))
  assert.ok(MEMORY_SCOPES.includes('workspace'))
  assert.ok(MEMORY_SCOPES.includes('task'))
})

test('F2: directory-based disk layout is created', async () => {
  const { db, service, dataDir } = await setup()
  try {
    const memoryDir = join(dataDir, 'memory')
    const longTermPath = join(memoryDir, 'MEMORY.md')
    ensureMemoryFiles(memoryDir, longTermPath)

    assert.ok(existsSync(join(memoryDir, 'global')), 'global/ dir exists')
    assert.ok(existsSync(join(memoryDir, 'family')), 'family/ dir exists')
    assert.ok(existsSync(join(memoryDir, 'family', 'claude')), 'family/claude/ dir exists')
    assert.ok(existsSync(join(memoryDir, 'workspace')), 'workspace/ dir exists')
    assert.ok(existsSync(join(memoryDir, 'task')), 'task/ dir exists')
    
    assert.ok(existsSync(join(memoryDir, 'global', 'index.md')), 'global index exists')
    assert.ok(existsSync(join(memoryDir, 'family', 'claude', 'index.md')), 'family index exists')
  } finally {
    await db.close()
  }
})

test('F3: workspace_bootstrap response contains tiered memory', async () => {
  const { db, service, dataDir } = await setup()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    
    const opts = (service as any).options
    ensureMemoryFiles(opts.memoryDir, opts.longTermMemoryPath)

    // 1. Seed some memory
    appendDailyMemoryEntry(opts.memoryDir, {
      note: 'Always test.',
      scope: 'global',
      topic: 'Global Lesson'
    })
    
    // Register a claude agent
    const agent = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess1'
    })

    appendDailyMemoryEntry(opts.memoryDir, {
      note: 'Claude is fast.',
      scope: 'family',
      agentFamily: 'claude',
      topic: 'Claude Lesson'
    })

    appendDailyMemoryEntry(opts.memoryDir, {
      note: 'WS1 is special.',
      scope: 'workspace',
      projectPath: '/tmp/ws1',
      topic: 'Workspace Lesson'
    })

    // Sync markdown docs (to index them)
    await service.syncMarkdownDocs(listMarkdownMemoryDocs(opts.dataDir, opts.memoryDir, opts.longTermMemoryPath))

    // 2. Bootstrap
    const bootstrap = await service.workspaceBootstrap('ws1', agent.id)
    assert.ok(bootstrap?.memory, 'memory object exists')
    assert.ok(bootstrap.memory.global.some(m => m.topic === 'Global Lesson'), 'global memory found')
    assert.ok(bootstrap.memory.family.some(m => m.topic === 'Claude Lesson'), 'family memory found')
    assert.ok(bootstrap.memory.workspace.some(m => m.topic === 'Workspace Lesson'), 'workspace memory found')
    
    
    
    
  } finally {
    await db.close()
  }
})

test('F4: search_memory isolates by projectPath strictly for workspace memory', async () => {
  const { db, service } = await setup()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    service.upsertWorkspace({ id: 'ws2', title: 'WS2', paths: ['/tmp/ws2'] })
    
    const opts = (service as any).options
    ensureMemoryFiles(opts.memoryDir, opts.longTermMemoryPath)

    // Global memory (should be visible everywhere)
    appendDailyMemoryEntry(opts.memoryDir, {
      note: 'Applies everywhere.',
      scope: 'global',
      topic: 'Global Rule'
    })

    // Workspace 1 memory
    appendDailyMemoryEntry(opts.memoryDir, {
      note: 'Only for WS1.',
      scope: 'workspace',
      projectPath: '/tmp/ws1',
      topic: 'WS1 Rule'
    })

    // Workspace 2 memory
    appendDailyMemoryEntry(opts.memoryDir, {
      note: 'Only for WS2.',
      scope: 'workspace',
      projectPath: '/tmp/ws2',
      topic: 'WS2 Rule'
    })

    await service.syncMarkdownDocs(listMarkdownMemoryDocs(opts.dataDir, opts.memoryDir, opts.longTermMemoryPath))

    // Search from WS1
    const results1 = await service.searchMemory('Applies Only WS1', { projectPath: '/tmp/ws1' })
    const ids1 = results1.map(r => r.topic)
    assert.ok(ids1.includes('Global Rule'), 'WS1 sees Global Rule')
    assert.ok(ids1.includes('WS1 Rule'), 'WS1 sees WS1 Rule')
    assert.ok(!ids1.includes('WS2 Rule'), 'WS1 DOES NOT see WS2 Rule')

    // Search from WS2
    const results2 = await service.searchMemory('Applies Only WS2', { projectPath: '/tmp/ws2' })
    const ids2 = results2.map(r => r.topic)
    assert.ok(ids2.includes('Global Rule'), 'WS2 sees Global Rule')
    assert.ok(ids2.includes('WS2 Rule'), 'WS2 sees WS2 Rule')
    assert.ok(!ids2.includes('WS1 Rule'), 'WS2 DOES NOT see WS1 Rule')
  } finally {
    await db.close()
  }
})

test('F5: project-scoped compatibility memory stays isolated during search', async () => {
  const { db, service } = await setup()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    service.upsertWorkspace({ id: 'ws10', title: 'WS10', paths: ['/tmp/ws10'] })

    const opts = (service as any).options
    ensureMemoryFiles(opts.memoryDir, opts.longTermMemoryPath)

    appendDailyMemoryEntry(opts.memoryDir, {
      note: 'isolationtoken preference for workspace one.',
      scope: 'preferences',
      projectPath: '/tmp/ws1',
      topic: 'pref/ws1'
    })

    appendDailyMemoryEntry(opts.memoryDir, {
      note: 'isolationtoken lesson for workspace ten.',
      scope: 'lessons',
      projectPath: '/tmp/ws10',
      topic: 'lesson/ws10'
    })

    appendDailyMemoryEntry(opts.memoryDir, {
      note: 'isolationtoken global rule for every workspace.',
      scope: 'global',
      topic: 'global/all'
    })

    appendFileSync(
      join(opts.memoryDir, 'global', 'index.md'),
      [
        '## 2026-06-24T00:00:00.000Z',
        '- scope=preferences | project=/tmp/ws10 | topic=legacy%2Fws10',
        '- note: isolationtoken legacy preference that must remain workspace ten only.',
        ''
      ].join('\n'),
      'utf-8'
    )

    await service.syncMarkdownDocs(listMarkdownMemoryDocs(opts.dataDir, opts.memoryDir, opts.longTermMemoryPath))

    const rows = await service.searchMemory('isolationtoken', { projectPath: '/tmp/ws1' })
    const topics = rows.map((row) => row.topic).sort()
    assert.ok(topics.includes('pref/ws1'), 'WS1 sees its project preference')
    assert.ok(topics.includes('global/all'), 'WS1 sees global memory')
    assert.equal(topics.includes('lesson/ws10'), false, 'WS1 does not see /tmp/ws10 lesson')
    assert.equal(topics.includes('legacy/ws10'), false, 'WS1 does not see legacy global fallback tagged for /tmp/ws10')

    const indexedDocs = await service.searchMemory('isolationtoken', { projectPath: '/tmp/ws10' })
    const ws10Topics = indexedDocs.map((row) => row.topic).sort()
    assert.ok(ws10Topics.includes('lesson/ws10'), 'WS10 sees its project lesson')
    assert.ok(ws10Topics.includes('legacy/ws10'), 'WS10 sees its legacy project-tagged preference')
    assert.equal(ws10Topics.includes('pref/ws1'), false, 'WS10 does not see /tmp/ws1 preference')
  } finally {
    await db.close()
  }
})

test('F4 regression: legacy body-tagged preferences and lessons with null project_path stay workspace-scoped', async () => {
  const { db, service } = await setup()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    service.upsertWorkspace({ id: 'ws2', title: 'WS2', paths: ['/tmp/ws2'] })

    const sqlite = db.getAdapter().requireSqlite()
    const insertDoc = sqlite.prepare(`
      INSERT INTO memory_docs (
        path, scope, project_path, content, updated_at,
        sensitivity, importance, memory_type, topic, archived, access_count
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    const insertFts = sqlite.prepare(`
      INSERT INTO memory_docs_fts (rowid, path, content)
      VALUES (?, ?, ?)
    `)
    const insertLegacy = (path: string, scope: 'preferences' | 'lessons', memoryType: 'preference' | 'lesson', content: string) => {
      const result = insertDoc.run(
        path,
        scope,
        null,
        content,
        '2026-06-26T00:00:00.000Z',
        'public',
        0,
        memoryType,
        null,
        0,
        0
      )
      insertFts.run(Number(result.lastInsertRowid), path, content)
    }

    insertLegacy(
      'memory/preferences.md#legacy-ws1',
      'preferences',
      'preference',
      [
        '## 2026-06-26T00:00:00.000Z',
        '- scope=preferences | project=/tmp/ws1 | topic=legacy%2Fws1',
        '- note: legacybodytoken preference that belongs to workspace one.',
        ''
      ].join('\n')
    )
    insertLegacy(
      'memory/preferences.md#legacy-ws2',
      'preferences',
      'preference',
      [
        '## 2026-06-26T00:00:00.000Z',
        '- scope=preferences | project=/tmp/ws2 | topic=legacy%2Fws2',
        '- note: legacybodytoken preference that belongs to workspace two.',
        ''
      ].join('\n')
    )
    insertLegacy(
      'memory/lessons.md#legacy-ws2-lesson',
      'lessons',
      'lesson',
      [
        '## 2026-06-26T00:00:00.000Z',
        '- scope=lessons | projectPath=/tmp/ws2 | topic=legacy%2Fws2-lesson',
        '- note: legacybodytoken onboarding invariant for workspace two release checks.',
        ''
      ].join('\n')
    )
    insertLegacy(
      'memory/preferences.md#legacy-global',
      'preferences',
      'preference',
      [
        '## 2026-06-26T00:00:00.000Z',
        '- scope=preferences | topic=legacy%2Fglobal',
        '- note: legacybodytoken unscoped preference visible in unscoped search.',
        ''
      ].join('\n')
    )

    const ws1Rows = await service.searchMemory('legacybodytoken', { projectPath: '/tmp/ws1' })
    const ws1Paths = ws1Rows.map((row) => row.path).sort()
    assert.ok(ws1Paths.includes('memory/preferences.md#legacy-ws1'), 'WS1 sees its body-tagged legacy preference')
    assert.equal(ws1Paths.includes('memory/preferences.md#legacy-ws2'), false, 'WS1 does not see WS2 body-tagged legacy preference')
    assert.equal(ws1Paths.includes('memory/lessons.md#legacy-ws2-lesson'), false, 'WS1 does not see WS2 body-tagged legacy lesson')

    const ws2Rows = await service.searchMemory('legacybodytoken', { projectPath: '/tmp/ws2' })
    const ws2Paths = ws2Rows.map((row) => row.path).sort()
    assert.ok(ws2Paths.includes('memory/preferences.md#legacy-ws2'), 'WS2 sees its body-tagged legacy preference')
    assert.ok(ws2Paths.includes('memory/lessons.md#legacy-ws2-lesson'), 'WS2 sees its body-tagged legacy lesson')
    assert.equal(ws2Paths.includes('memory/preferences.md#legacy-ws1'), false, 'WS2 does not see WS1 body-tagged legacy preference')

    const unscopedRows = await service.searchMemory('legacybodytoken')
    const unscopedPaths = unscopedRows.map((row) => row.path).sort()
    assert.ok(unscopedPaths.includes('memory/preferences.md#legacy-global'), 'unscoped search still sees unscoped legacy preference')
    assert.equal(unscopedPaths.includes('memory/preferences.md#legacy-ws1'), false, 'unscoped search does not expose workspace-bound legacy preference')
    assert.equal(unscopedPaths.includes('memory/preferences.md#legacy-ws2'), false, 'unscoped search does not expose sibling workspace-bound legacy preference')
    assert.equal(unscopedPaths.includes('memory/lessons.md#legacy-ws2-lesson'), false, 'unscoped search does not expose workspace-bound legacy lesson')
  } finally {
    await db.close()
  }
})
