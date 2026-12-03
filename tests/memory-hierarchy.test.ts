import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryService } from '../src/core/service.js'
import { startWebServer } from '../src/web/server.js'
import { createTestMemoryDb } from './support/memory-db.js'

test('memory hierarchy groups docs and lessons by workspace namespace and category', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db)
  try {
    service.upsertWorkspace({ id: 'ws-memory', title: 'Memory WS', paths: ['/tmp/ws-memory'] })
    seedMemoryDoc(db.raw(), {
      path: 'memory/repo/ws.md',
      scope: 'repo',
      projectPath: '/tmp/ws-memory/app',
      content: 'Workspace implementation note with [[related-memory]].',
      updatedAt: '2026-05-15T10:00:00.000Z',
      memoryType: 'decision',
      topic: 'runtime/dispatch'
    })
    seedMemoryDoc(db.raw(), {
      path: 'memory/global.md',
      scope: 'global',
      projectPath: null,
      content: 'Global operator note.',
      updatedAt: '2026-05-15T09:00:00.000Z',
      memoryType: 'preference',
      topic: 'operator'
    })
    service.saveLesson({
      id: 'lesson-memory',
      category: 'decision',
      title: 'Lesson decision',
      insight: 'Use the memory tree for browsing.',
      confidence: 0.9,
      importance: 2
    })

    const tree = await service.getMemoryTree('ws-memory')
    const workspace = tree.workspaces.find((item) => item.id === 'ws-memory')
    assert.ok(workspace)
    const repo = workspace.namespaces.find((item) => item.name === 'repo')
    assert.equal(repo?.count, 1)
    assert.equal(repo?.categories[0]?.name, 'decision')
    assert.equal(repo?.categories[0]?.recentRecords[0]?.title, 'runtime/dispatch')

    const global = tree.workspaces.find((item) => item.id === 'global')
    assert.ok(global?.namespaces.some((item) => item.name === 'global'))
    assert.ok(global?.namespaces.some((item) => item.name === 'lessons'))

    const repoOnlyTree = await service.getMemoryTree({ workspaceId: 'ws-memory', namespace: 'repo' })
    const repoOnlyWorkspace = repoOnlyTree.workspaces.find((item) => item.id === 'ws-memory')
    assert.deepEqual(repoOnlyWorkspace?.namespaces.map((item) => item.name), ['repo'])
    const repoOnlyGlobal = repoOnlyTree.workspaces.find((item) => item.id === 'global')
    assert.deepEqual(repoOnlyGlobal?.namespaces, [])
  } finally {
    await db.close()
  }
})

test('memory record pagination filters category and returns details newest first', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db)
  try {
    service.upsertWorkspace({ id: 'ws-memory', title: 'Memory WS', paths: ['/tmp/ws-memory'] })
    seedMemoryDoc(db.raw(), {
      path: 'memory/repo/old.md',
      scope: 'repo',
      projectPath: '/tmp/ws-memory/app',
      content: 'Old note.',
      updatedAt: '2026-05-15T08:00:00.000Z',
      memoryType: 'decision',
      topic: 'old'
    })
    seedMemoryDoc(db.raw(), {
      path: 'memory/repo/new.md',
      scope: 'repo',
      projectPath: '/tmp/ws-memory/app',
      content: 'New note with [[link-target]].',
      updatedAt: '2026-05-15T11:00:00.000Z',
      memoryType: 'decision',
      topic: 'new'
    })

    const firstPage = await service.listMemoryRecords({
      workspaceId: 'ws-memory',
      namespace: 'repo',
      category: 'decision',
      limit: 1
    })
    assert.equal(firstPage.items.length, 1)
    assert.equal(firstPage.items[0].title, 'new')
    assert.deepEqual(firstPage.items[0].relatedLinks, ['link-target'])
    assert.ok(firstPage.nextCursor)

    const secondPage = await service.listMemoryRecords({
      workspaceId: 'ws-memory',
      namespace: 'repo',
      category: 'decision',
      limit: 1,
      cursor: firstPage.nextCursor
    })
    assert.equal(secondPage.items[0].title, 'old')
  } finally {
    await db.close()
  }
})

test('workspace-scoped memory search excludes repo memory from other workspace paths', async () => {
  const harness = await createHarness()
  try {
    const workspaceA = join(harness.dataDir, 'workspace-a')
    const workspaceB = join(harness.dataDir, 'workspace-b')
    harness.service.upsertWorkspace({ id: 'ws-a', title: 'Workspace A', paths: [workspaceA] })
    harness.service.upsertWorkspace({ id: 'ws-b', title: 'Workspace B', paths: [workspaceB] })
    seedMemoryDoc(harness.db.raw(), {
      path: 'memory/repo/a.md',
      scope: 'repo',
      projectPath: join(workspaceA, 'repo'),
      content: 'shared-token alpha workspace repo note about build isolation.',
      updatedAt: '2026-05-15T12:00:00.000Z',
      memoryType: 'decision',
      topic: 'scope/a'
    })
    seedMemoryDoc(harness.db.raw(), {
      path: 'memory/repo/b.md',
      scope: 'repo',
      projectPath: join(workspaceB, 'repo'),
      content: 'shared-token beta workspace repo note about unrelated release work.',
      updatedAt: '2026-05-15T12:01:00.000Z',
      memoryType: 'decision',
      topic: 'scope/b'
    })
    seedMemoryDoc(harness.db.raw(), {
      path: 'memory/global/shared.md',
      scope: 'global',
      projectPath: null,
      content: 'shared-token global operator preference note for cross-workspace context.',
      updatedAt: '2026-05-15T12:02:00.000Z',
      memoryType: 'preference',
      topic: 'scope/global'
    })

    const response = await fetch(`${harness.baseUrl}/api/memory/search?namespace=work&query=shared-token&workspaceId=ws-a&limit=10`)
    assert.equal(response.status, 200)
    const payload = await response.json() as any
    const topics = payload.results.map((item: any) => item.topic).sort()
    assert.deepEqual(topics, ['scope/a', 'scope/global'])
    assert.equal(payload.results.find((item: any) => item.topic === 'scope/a')?.visibility, 'workspace')
    assert.equal(payload.results.find((item: any) => item.topic === 'scope/global')?.visibility, 'global')
    assert.equal(payload.results.some((item: any) => item.topic === 'scope/b'), false)
  } finally {
    await harness.close()
  }
})

test('memory hierarchy web endpoints expose tree and paginated records', async () => {
  const harness = await createHarness()
  try {
    harness.service.upsertWorkspace({ id: 'ws-memory-api', title: 'Memory API WS', paths: [harness.dataDir] })
    seedMemoryDoc(harness.db.raw(), {
      path: 'memory/repo/api.md',
      scope: 'repo',
      projectPath: join(harness.dataDir, 'repo'),
      content: 'API note.',
      updatedAt: '2026-05-15T12:00:00.000Z',
      memoryType: 'decision',
      topic: 'api/tree'
    })
    seedMemoryDoc(harness.db.raw(), {
      path: 'memory/preferences/api.md',
      scope: 'preferences',
      projectPath: join(harness.dataDir, 'repo'),
      content: 'API preference.',
      updatedAt: '2026-05-15T12:01:00.000Z',
      memoryType: 'preference',
      topic: 'api/preferences'
    })

    const treeResponse = await fetch(`${harness.baseUrl}/api/memory/tree?workspaceId=ws-memory-api`)
    assert.equal(treeResponse.status, 200)
    const tree = await treeResponse.json() as any
    assert.equal(tree.ok, true)
    assert.equal(tree.workspaces.some((workspace: any) => workspace.id === 'ws-memory-api'), true)

    const repoTreeResponse = await fetch(`${harness.baseUrl}/api/memory/tree?workspaceId=ws-memory-api&memoryNamespace=repo`)
    assert.equal(repoTreeResponse.status, 200)
    const repoTree = await repoTreeResponse.json() as any
    const repoWorkspace = repoTree.workspaces.find((workspace: any) => workspace.id === 'ws-memory-api')
    assert.deepEqual(repoWorkspace.namespaces.map((item: any) => item.name), ['repo'])

    const recordsResponse = await fetch(`${harness.baseUrl}/api/memory/records?workspaceId=ws-memory-api&memoryNamespace=repo&category=decision&limit=10`)
    assert.equal(recordsResponse.status, 200)
    const records = await recordsResponse.json() as any
    assert.equal(records.ok, true)
    assert.equal(records.items[0].title, 'api/tree')
    assert.equal(records.items[0].body, 'API note.')
  } finally {
    await harness.close()
  }
})

test('memory tree builder handles one thousand records under the load budget', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db)
  try {
    service.upsertWorkspace({ id: 'ws-large-memory', title: 'Large Memory WS', paths: ['/tmp/ws-large-memory'] })
    const raw = db.raw()
    const insert = raw.prepare(`
      INSERT INTO memory_docs (
        path, scope, project_path, content, updated_at, sensitivity, importance,
        memory_type, topic, archived
      ) VALUES (?, 'repo', '/tmp/ws-large-memory/app', ?, ?, 'public', 1, 'decision', ?, 0)
    `)
    const transaction = raw.transaction(() => {
      for (let index = 0; index < 1000; index++) {
        const suffix = String(index).padStart(4, '0')
        insert.run(
          `memory/repo/record-${suffix}.md`,
          `Record ${suffix}`,
          `2026-05-15T10:${String(index % 60).padStart(2, '0')}:00.000Z`,
          `topic-${index % 10}`
        )
      }
    })
    transaction()

    const started = performance.now()
    const tree = await service.getMemoryTree('ws-large-memory')
    const elapsed = performance.now() - started
    const workspace = tree.workspaces.find((item) => item.id === 'ws-large-memory')
    assert.equal(workspace?.namespaces[0]?.count, 1000)
    assert.ok(elapsed < 500, `expected tree build under 500ms, got ${elapsed}ms`)
  } finally {
    await db.close()
  }
})

function seedMemoryDoc(db: any, input: {
  path: string
  scope: string
  projectPath: string | null
  content: string
  updatedAt: string
  memoryType: string
  topic: string
}) {
  const inserted = db.prepare(`
    INSERT INTO memory_docs (
      path, scope, project_path, content, updated_at, sensitivity, importance,
      memory_type, topic, archived
    ) VALUES (?, ?, ?, ?, ?, 'public', 1, ?, ?, 0)
  `).run(
    input.path,
    input.scope,
    input.projectPath,
    input.content,
    input.updatedAt,
    input.memoryType,
    input.topic
  )
  db.prepare(`
    INSERT INTO memory_docs_fts (rowid, path, content)
    VALUES (?, ?, ?)
  `).run(inserted.lastInsertRowid, input.path, input.content)
}

async function createHarness() {
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-memory-hierarchy-'))
  const dbPath = join(dataDir, 'memory.db')
  const memoryDir = join(dataDir, 'memory')
  const longTermMemoryPath = join(dataDir, 'MEMORY.md')
  const eventsDir = join(dataDir, 'events')
  const logsDir = join(dataDir, 'logs')
  const snapshotsDir = join(dataDir, 'snapshots')
  const envBackup = backupEnv([
    'CODORQ_DIR',
    'CODORQ_DB_ENGINE',
    'NODE_ENV',
    'CODORQ_NAMESPACE',
    'CODORQ_EVENTS_ENABLED',
    'CODORQ_EVENTS_DIR',
    'CODORQ_LOGGING_ENABLED',
    'CODORQ_LOGGING_DIR',
    'CODORQ_LOGGING_CONSOLE',
    'CODORQ_WATCH_ENABLED',
    'CODORQ_SEMANTIC_ENABLED'
  ])

  const db = await createTestMemoryDb({
    dataDir,
    dbPath,
    memoryDir,
    longTermMemoryPath,
    events: { enabled: false, dir: eventsDir },
    logging: { enabled: false, dir: logsDir, console: false, minLevel: 'info' },
    snapshots: { dir: snapshotsDir }
  })
  const service = new MemoryService(db, { namespace: 'work', dataDir } as any)

  process.env.CODORQ_DIR = dataDir
  process.env.CODORQ_DB_ENGINE = 'sqlite'
  process.env.NODE_ENV = 'test'
  process.env.CODORQ_NAMESPACE = 'work'
  process.env.CODORQ_EVENTS_ENABLED = 'false'
  process.env.CODORQ_EVENTS_DIR = eventsDir
  process.env.CODORQ_LOGGING_ENABLED = 'false'
  process.env.CODORQ_LOGGING_DIR = logsDir
  process.env.CODORQ_LOGGING_CONSOLE = 'false'
  process.env.CODORQ_WATCH_ENABLED = 'false'
  process.env.CODORQ_SEMANTIC_ENABLED = 'false'

  const runtime = await startWebServer({
    host: '127.0.0.1',
    port: 0,
    frontendDistDir: join(process.cwd(), 'web', 'dist')
  })

  return {
    dataDir,
    db,
    service,
    baseUrl: `http://${runtime.host}:${runtime.port}`,
    close: async () => {
      runtime.close()
      restoreEnv(envBackup)
      await db.close()
      rmSync(dataDir, { recursive: true, force: true })
    }
  }
}

function backupEnv(keys: string[]): Record<string, string | undefined> {
  return Object.fromEntries(keys.map((key) => [key, process.env[key]]))
}

function restoreEnv(snapshot: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(snapshot)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
}
