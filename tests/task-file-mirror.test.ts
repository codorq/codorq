import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/core/service.js'
import { taskMirrorPath, taskQueueMirrorPath, TASK_QUEUE_BODY_SIZE_BUDGET_BYTES } from '../src/core/task-file-mirror.js'
import { createTestMemoryDb } from './support/memory-db.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'

const semanticDisabled: SemanticRuntimeConfig = {
  enabled: false,
  provider: 'local-hash',
  model: 'local-hash-v1',
  dims: 384,
  minScore: 0.22,
  maxCandidates: 400,
  scoreWeight: 2,
  commandTimeoutMs: 8000
}

async function setup() {
  const memoryDb = await createTestMemoryDb()
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-task-file-mirror-'))
  const service = new MemoryService(memoryDb, {
    redactSensitive: false,
    dataDir,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled
  })
  const workspaceId = `ws-mirror-${Math.random().toString(36).slice(2)}`
  await service.upsertWorkspace({ id: workspaceId, title: 'Task Mirror', paths: ['/tmp/task-mirror'] })
  const dev = await service.registerAgentInstance({ workspaceId, family: 'codex', roles: ['dev'] })
  await service.startRuntimeSessionAsync({ workspaceId, agentId: dev.id, sessionId: `${dev.id}-session` })
  return { memoryDb, dataDir, service, workspaceId, dev }
}

test('task create and update write task detail and affected status queue mirrors', async () => {
  const { memoryDb, dataDir, service, workspaceId, dev } = await setup()
  try {
    const listId = `work::workspace-${workspaceId}`
    const task = service.createTask({
      listId,
      title: 'Mirror task detail',
      description: 'Implement the task mirror projection.',
      status: 'ready',
      priority: 1,
      complexity: 3,
      actorAgentId: dev.id,
      metadata: {
        workspaceId,
        assignedAgentId: dev.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['task mirror exists'],
        testPlan: ['compare mirror with task detail']
      }
    })

    const taskPath = taskMirrorPath(dataDir, workspaceId, task.id)
    const readyQueuePath = taskQueueMirrorPath(dataDir, workspaceId, 'ready')
    assert.equal(existsSync(taskPath), true)
    assert.equal(existsSync(readyQueuePath), true)

    const createdMirror = readFileSync(taskPath, 'utf8')
    const detail = service.getTaskDetail(task.id)
    assert.equal(detail?.title, task.title)
    assert.ok(createdMirror.includes(`# ${detail?.title}`))
    assert.ok(createdMirror.includes('Status: ready'))
    assert.ok(createdMirror.includes('Priority: P1'))
    assert.ok(createdMirror.includes('Complexity: C3'))
    assert.ok(createdMirror.includes(`Assigned: ${dev.id}`))
    assert.ok(createdMirror.includes('- task mirror exists'))
    assert.ok(createdMirror.includes('- compare mirror with task detail'))
    assert.ok(readFileSync(readyQueuePath, 'utf8').includes(task.id))

    const updated = service.updateTask({
      id: task.id,
      status: 'in_progress',
      title: 'Mirror task detail updated',
      priority: 0,
      actorAgentId: dev.id,
      metadata: { requiredRoles: ['dev', 'backend_dev'] }
    })

    const updatedMirror = readFileSync(taskPath, 'utf8')
    const inProgressQueue = readFileSync(taskQueueMirrorPath(dataDir, workspaceId, 'in_progress'), 'utf8')
    const readyQueue = readFileSync(readyQueuePath, 'utf8')
    const statusList = await service.listTasksByStatusAsync(listId, 'in_progress')

    assert.equal(updated.title, 'Mirror task detail updated')
    assert.ok(updatedMirror.includes('# Mirror task detail updated'))
    assert.ok(updatedMirror.includes('Status: in_progress'))
    assert.ok(updatedMirror.includes('Priority: P0'))
    assert.ok(updatedMirror.includes('Required Roles: dev, backend_dev'))
    assert.ok(statusList.items.some((item) => item.id === task.id))
    assert.ok(inProgressQueue.includes(task.id))
    assert.ok(!readyQueue.includes(task.id))
    assert.ok(Buffer.byteLength(inProgressQueue, 'utf8') <= TASK_QUEUE_BODY_SIZE_BUDGET_BYTES + 512)
  } finally {
    await memoryDb.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('dependency and workflow mutations refresh the task detail mirror', async () => {
  const { memoryDb, dataDir, service, workspaceId, dev } = await setup()
  try {
    const listId = `work::workspace-${workspaceId}`
    const parent = service.createTask({
      listId,
      title: 'Parent summary task',
      status: 'ready',
      actorAgentId: dev.id,
      metadata: {
        workspaceId,
        assignedAgentId: dev.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['parent done'],
        testPlan: ['parent verified']
      }
    })
    const child = service.createTask({
      listId,
      title: 'Child blocked by parent',
      status: 'ready',
      actorAgentId: dev.id,
      metadata: {
        workspaceId,
        assignedAgentId: dev.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['child done'],
        testPlan: ['child verified']
      }
    })

    service.addTaskDependency({ taskId: child.id, dependsOnTaskId: parent.id, actorAgentId: dev.id })

    const childMirror = readFileSync(taskMirrorPath(dataDir, workspaceId, child.id), 'utf8')
    const blockedQueue = readFileSync(taskQueueMirrorPath(dataDir, workspaceId, 'blocked'), 'utf8')
    assert.ok(childMirror.includes('## Dependencies'))
    assert.ok(childMirror.includes(`- ${parent.id}`))
    assert.ok(blockedQueue.includes(child.id))

    service.upsertSummaryWorkflowState({
      summaryTaskId: parent.id,
      workspaceId,
      state: {
        workflow: 'delivery',
        phase: 'execution',
        planStatus: 'approved',
        executionReady: true
      }
    })

    const parentMirror = readFileSync(taskMirrorPath(dataDir, workspaceId, parent.id), 'utf8')
    assert.ok(parentMirror.includes('## Workflow'))
    assert.ok(parentMirror.includes('- workflow: delivery'))
    assert.ok(parentMirror.includes('- phase: execution'))
    assert.ok(parentMirror.includes('- planStatus: approved'))
    assert.ok(parentMirror.includes('- executionReady: true'))
  } finally {
    await memoryDb.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})
