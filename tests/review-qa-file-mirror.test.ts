import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/core/service.js'
import {
  findingByTaskMirrorPath,
  openFindingsMirrorPath,
  qaByTaskMirrorPath,
  qaRecentMirrorPath
} from '../src/core/review-qa-file-mirror.js'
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
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-review-qa-file-mirror-'))
  const service = new MemoryService(memoryDb, {
    redactSensitive: false,
    dataDir,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled
  })
  const workspaceId = `ws-review-qa-${Math.random().toString(36).slice(2)}`
  await service.upsertWorkspace({ id: workspaceId, title: 'Review QA Mirror', paths: ['/tmp/review-qa-mirror'] })
  const dev = await service.registerAgentInstance({ workspaceId, family: 'codex', roles: ['dev'] })
  const reviewer = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['reviewer'] })
  const qa = await service.registerAgentInstance({ workspaceId, family: 'antigravity', roles: ['qa'] })
  await service.startRuntimeSessionAsync({ workspaceId, agentId: dev.id, sessionId: `${dev.id}-session` })
  await service.startRuntimeSessionAsync({ workspaceId, agentId: reviewer.id, sessionId: `${reviewer.id}-session` })
  await service.startRuntimeSessionAsync({ workspaceId, agentId: qa.id, sessionId: `${qa.id}-session` })
  const task = service.createTask({
    listId: `work::workspace-${workspaceId}`,
    title: 'Review QA mirror task',
    status: 'ready',
    actorAgentId: dev.id,
    metadata: {
      workspaceId,
      assignedAgentId: dev.id,
      requiredRoles: ['dev'],
      acceptanceCriteria: ['done'],
      testPlan: ['verify']
    }
  })
  return { memoryDb, dataDir, service, workspaceId, dev, reviewer, qa, task }
}

test('review finding create and update write task-scoped and open finding mirrors', async () => {
  const { memoryDb, dataDir, service, workspaceId, reviewer, task } = await setup()
  try {
    const finding = service.createReviewFinding({
      workspaceId,
      taskId: task.id,
      authorAgentId: reviewer.id,
      severity: 'high',
      category: 'bug',
      title: 'Mirror misses accepted finding',
      detail: 'The task-scoped finding mirror must include the full finding detail.',
      filePath: 'src/core/example.ts',
      line: 42,
      proposedFix: 'Write the mirror after finding mutation.'
    })

    const taskPath = findingByTaskMirrorPath(dataDir, workspaceId, task.id)
    const openPath = openFindingsMirrorPath(dataDir, workspaceId)
    assert.equal(existsSync(taskPath), true)
    assert.equal(existsSync(openPath), true)

    const taskMirror = readFileSync(taskPath, 'utf8')
    const openMirror = readFileSync(openPath, 'utf8')
    const listed = service.listReviewFindings(workspaceId, { taskId: task.id, scope: 'raw' })

    assert.equal(listed.length, 1)
    assert.equal(listed[0]?.id, finding.id)
    assert.ok(taskMirror.includes(`# Findings for ${task.id}`))
    assert.ok(taskMirror.includes('sourceTool: review_finding_list'))
    assert.ok(taskMirror.includes('call review_finding_list through MCP'))
    assert.ok(taskMirror.includes('Mirror misses accepted finding'))
    assert.ok(taskMirror.includes('src/core/example.ts:42'))
    assert.ok(taskMirror.includes('Write the mirror after finding mutation.'))
    assert.ok(openMirror.includes(finding.id))

    service.updateReviewFinding({ id: finding.id, status: 'fixed', detail: 'Fixed after review.' })

    const updatedTaskMirror = readFileSync(taskPath, 'utf8')
    const updatedOpenMirror = readFileSync(openPath, 'utf8')
    assert.ok(updatedTaskMirror.includes('Status: fixed'))
    assert.ok(updatedTaskMirror.includes('Fixed after review.'))
    assert.ok(!updatedOpenMirror.includes(finding.id))
  } finally {
    await memoryDb.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('QA result add writes task-scoped and recent QA mirrors', async () => {
  const { memoryDb, dataDir, service, workspaceId, qa, task } = await setup()
  try {
    const result = service.addQaResult({
      workspaceId,
      taskId: task.id,
      agentId: qa.id,
      outcome: 'fail',
      executedChecks: ['npm run typecheck', 'node --test tests/review-qa-file-mirror.test.ts'],
      failingChecks: ['node --test tests/review-qa-file-mirror.test.ts'],
      notes: 'Mirror did not include QA failure notes.'
    })

    const taskPath = qaByTaskMirrorPath(dataDir, workspaceId, task.id)
    const recentPath = qaRecentMirrorPath(dataDir, workspaceId)
    assert.equal(existsSync(taskPath), true)
    assert.equal(existsSync(recentPath), true)

    const taskMirror = readFileSync(taskPath, 'utf8')
    const recentMirror = readFileSync(recentPath, 'utf8')
    const listed = service.listQaResults(workspaceId, { taskId: task.id })

    assert.equal(listed.length, 1)
    assert.equal(listed[0]?.id, result.id)
    assert.ok(taskMirror.includes(`# QA Results for ${task.id}`))
    assert.ok(taskMirror.includes('sourceTool: qa_result_list'))
    assert.ok(taskMirror.includes('call qa_result_list through MCP'))
    assert.ok(taskMirror.includes('## fail'))
    assert.ok(taskMirror.includes('npm run typecheck'))
    assert.ok(taskMirror.includes('Mirror did not include QA failure notes.'))
    assert.ok(recentMirror.includes(result.id))
    assert.ok(recentMirror.includes(`task=${task.id}`))
  } finally {
    await memoryDb.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('service init backfills review and QA mirrors from existing records', async () => {
  const { memoryDb, dataDir, service, workspaceId, reviewer, qa, task } = await setup()
  try {
    const finding = service.createReviewFinding({
      workspaceId,
      taskId: task.id,
      authorAgentId: reviewer.id,
      severity: 'medium',
      category: 'bug',
      title: 'Backfill missing finding mirror',
      detail: 'Startup should refresh existing finding mirrors.'
    })
    service.updateReviewFinding({ id: finding.id, status: 'fixed', detail: 'Fixed findings still need task-scoped backfill.' })
    const result = service.addQaResult({
      workspaceId,
      taskId: task.id,
      agentId: qa.id,
      outcome: 'pass',
      executedChecks: ['live qa_result_add smoke'],
      notes: 'Startup should refresh existing QA mirrors.'
    })

    const findingPath = findingByTaskMirrorPath(dataDir, workspaceId, task.id)
    const openPath = openFindingsMirrorPath(dataDir, workspaceId)
    const qaPath = qaByTaskMirrorPath(dataDir, workspaceId, task.id)
    const recentPath = qaRecentMirrorPath(dataDir, workspaceId)
    rmSync(join(dataDir, 'workspaces', workspaceId, 'findings'), { recursive: true, force: true })
    rmSync(join(dataDir, 'workspaces', workspaceId, 'qa'), { recursive: true, force: true })

    assert.equal(existsSync(findingPath), false)
    assert.equal(existsSync(openPath), false)
    assert.equal(existsSync(qaPath), false)
    assert.equal(existsSync(recentPath), false)

    const recoveredService = new MemoryService(memoryDb, {
      redactSensitive: false,
      dataDir,
      namespace: 'work',
      policy: 'default',
      sensitivity: 'private',
      semantic: semanticDisabled,
      backgroundTimersDisabled: true
    })
    await recoveredService.init()
    await recoveredService.close()

    assert.equal(existsSync(findingPath), true)
    assert.equal(existsSync(openPath), true)
    assert.equal(existsSync(qaPath), true)
    assert.equal(existsSync(recentPath), true)
    const findingMirror = readFileSync(findingPath, 'utf8')
    assert.ok(findingMirror.includes(finding.id))
    assert.ok(findingMirror.includes('Status: fixed'))
    assert.ok(readFileSync(qaPath, 'utf8').includes(result.id))
    assert.ok(readFileSync(recentPath, 'utf8').includes(result.id))
    assert.ok(readFileSync(recentPath, 'utf8').includes(`task=${task.id}`))
  } finally {
    await memoryDb.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})
