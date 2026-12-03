import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MemoryDb } from '../src/db/index.js'
import { MemoryService } from '../src/core/service.js'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { partialMemoryConfig } from './support/memory-db.js'
import { partialServiceOptions } from './support/service-options.js'

async function setup() {
  const dataDir = join(tmpdir(), `codorq-test-lifecycle-task-${randomUUID()}`)
  if (existsSync(dataDir)) rmSync(dataDir, { recursive: true })
  mkdirSync(join(dataDir, 'memory', 'session'), { recursive: true })
  const config = partialMemoryConfig({
    dataDir,
    memoryDir: join(dataDir, 'memory'),
    longTermMemoryPath: join(dataDir, 'memory', 'MEMORY.md'),
    events: { enabled: false, dir: join(dataDir, 'events') },
    namespace: 'test',
    policy: 'default' as const,
    sensitivity: 'public' as const,
    redactSensitive: true,
    db: { engine: 'sqlite' as const, sqlite: { path: join(dataDir, 'memory.db') } },
    semantic: { enabled: false, provider: 'local-hash' as const, maxCandidates: 100, minScore: 0.5, scoreWeight: 0.5 }
  })
  const db = new MemoryDb(config)
  const service = new MemoryService(db, partialServiceOptions({
    dataDir: config.dataDir,
    memoryDir: config.memoryDir,
    namespace: config.namespace,
    policy: config.policy,
    sensitivity: config.sensitivity,
    redactSensitive: config.redactSensitive,
    semantic: config.semantic
  }))
  await service.init()
  return { db, service, dataDir }
}

async function ensureWorkspace(service: MemoryService, id: string) {
  await service.upsertWorkspaceAsync({ id, title: id, paths: ['/tmp/' + id] })
}

test('runLifecycleCaptureAsync persists task context into candidate metadata', async () => {
  const { service } = await setup()
  await ensureWorkspace(service, 'ws-task-ctx')
  const result = await service.runLifecycleCaptureAsync({
    workspaceId: 'ws-task-ctx',
    trigger: 'session_end',
    note: 'wrapping up auth refactor',
    taskId: 'task-aaaaaaaa-1111-2222-3333-444444444444',
    taskTitle: 'Refactor auth middleware',
    taskStatus: 'in_progress',
    summaryTaskId: 'sum-bbbbbbbb-1111-2222-3333-555555555555',
    agentId: 'claude-test-1',
    family: 'claude'
  })
  assert.ok(result.candidateId, 'candidate id must be returned')

  const candidate = await service.getMemoryCandidateAsync(result.candidateId)
  assert.ok(candidate, 'candidate must be readable')
  const md = candidate!.metadata as Record<string, unknown>
  assert.equal(md.taskId, 'task-aaaaaaaa-1111-2222-3333-444444444444')
  assert.equal(md.taskTitle, 'Refactor auth middleware')
  assert.equal(md.taskStatus, 'in_progress')
  assert.equal(md.summaryTaskId, 'sum-bbbbbbbb-1111-2222-3333-555555555555')
  assert.equal(md.trigger, 'session_end')
})

test('runLifecycleCaptureAsync without task context omits the fields from metadata', async () => {
  const { service } = await setup()
  await ensureWorkspace(service, 'ws-no-task')
  const result = await service.runLifecycleCaptureAsync({
    workspaceId: 'ws-no-task',
    trigger: 'pre_compact',
    note: 'compaction trigger'
  })
  const candidate = await service.getMemoryCandidateAsync(result.candidateId)
  const md = candidate!.metadata as Record<string, unknown>
  assert.equal(md.trigger, 'pre_compact')
  assert.equal('taskId' in md, false)
  assert.equal('taskTitle' in md, false)
  assert.equal('taskStatus' in md, false)
  assert.equal('summaryTaskId' in md, false)
})

test('runLifecycleCaptureAsync with autoDigest stores structured digest fields on the candidate', async () => {
  const { service } = await setup()
  await ensureWorkspace(service, 'ws-digest-candidate')
  const agent = await service.registerAgentInstance({
    workspaceId: 'ws-digest-candidate',
    family: 'codex',
    roles: ['dev'],
    sessionId: 'sess-digest-candidate'
  })
  const listId = 'test::workspace-ws-digest-candidate'
  const task = service.createTask({
    listId,
    title: 'Digest capture task',
    status: 'ready',
    actorAgent: 'human',
    metadata: {
      workspaceId: 'ws-digest-candidate',
      requiredRoles: ['dev'],
      acceptanceCriteria: ['ac'],
      testPlan: ['tp'],
      assignedAgentId: agent.id
    }
  })
  service.updateTask({ id: task.id, status: 'in_progress', actorAgent: 'codex', actorAgentId: agent.id })

  const result = await service.runLifecycleCaptureAsync({
    workspaceId: 'ws-digest-candidate',
    trigger: 'pre_compact',
    autoDigest: true,
    agentId: agent.id,
    family: 'codex',
    sessionId: 'sess-digest-candidate'
  })
  const candidate = await service.getMemoryCandidateAsync(result.candidateId)
  const md = candidate!.metadata as Record<string, unknown>
  assert.equal(md.trigger, 'pre_compact')
  assert.equal(md.digest, true)
  assert.ok(Array.isArray(md.handoffs), 'candidate metadata should expose handoffs array')
  assert.ok(
    (md.handoffs as string[]).some((entry) => entry.includes('Digest capture task')),
    `handoffs should include content-bearing task context; got ${JSON.stringify(md.handoffs)}`
  )
  assert.ok(Array.isArray(md.recentChanges), 'candidate metadata should expose recentChanges array')
  assert.ok(Array.isArray(md.openBlockers), 'candidate metadata should expose openBlockers array')
  assert.ok(Array.isArray(md.nextSteps), 'candidate metadata should expose nextSteps array')
})

test('runLifecycleCaptureAsync writes task source-ref into the daily memory note', async () => {
  const { service, dataDir } = await setup()
  await ensureWorkspace(service, 'ws-note')
  const result = await service.runLifecycleCaptureAsync({
    workspaceId: 'ws-note',
    trigger: 'operator',
    note: 'manual checkpoint while debugging postgres adapter',
    taskId: 'task-cccccccc-1111-2222-3333-666666666666',
    taskTitle: 'Postgres adapter regression triage',
    taskStatus: 'review_in_progress'
  })
  assert.ok(result.notePath, 'note path must be returned when a note is provided')
  const content = readFileSync(result.notePath!, 'utf-8')
  assert.ok(content.includes('sourceType=task'), `note should record sourceType=task; got:\n${content}`)
  assert.ok(
    content.includes('sourceId=task-cccccccc-1111-2222-3333-666666666666'),
    `note should record sourceId=<taskId>; got:\n${content}`
  )
  assert.ok(
    content.includes('taskId:task-cccccccc-1111-2222-3333-666666666666'),
    `tags should include taskId:<taskId>; got:\n${content}`
  )
  assert.ok(
    content.includes('taskStatus:review_in_progress'),
    `tags should include taskStatus:<status>; got:\n${content}`
  )
  assert.ok(
    content.includes('topic=Postgres%20adapter%20regression%20triage'),
    `topic should be encoded in note; got:\n${content}`
  )
  // sanity check used dataDir
  assert.ok(result.notePath!.startsWith(dataDir), 'note path should be inside test dataDir')
})
