import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/core/service.js'
import { ensureMemoryFiles } from '../src/memory/files.js'
import { createTestMemoryDb } from './support/memory-db.js'

async function withCuratedService(run: (ctx: {
  service: MemoryService
  dataDir: string
  memoryDir: string
}) => Promise<void>): Promise<void> {
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-curated-memory-'))
  const memoryDir = join(dataDir, 'memory')
  const longTermMemoryPath = join(dataDir, 'MEMORY.md')
  const db = await createTestMemoryDb()
  ensureMemoryFiles(memoryDir, longTermMemoryPath)
  const service = new MemoryService(db, {
    namespace: 'work',
    dataDir,
    memoryDir,
    longTermMemoryPath,
    curatedMemoryBudgetChars: 600
  } as any)
  try {
    await run({ service, dataDir, memoryDir })
  } finally {
    await db.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
}

test('workspace_bootstrap injects curated global and workspace memory with utilization headers', async () => {
  await withCuratedService(async ({ service }) => {
    service.upsertWorkspace({ id: 'ws-curated', title: 'Curated Workspace', paths: ['/tmp/curated-ws'] })
    service.upsertCuratedMemory({
      scope: 'global',
      key: 'operator-rule',
      value: 'Use task state as the source of truth.'
    })
    service.upsertCuratedMemory({
      scope: 'workspace',
      projectPath: '/tmp/curated-ws',
      key: 'workspace-rule',
      value: 'Keep memory summaries short and reviewable.'
    })

    const bootstrap = await service.workspaceBootstrap('ws-curated', undefined, { sections: ['workspace', 'preferences'] })
    assert.ok(bootstrap?.memory?.curated?.global)
    assert.ok(bootstrap.memory.curated.workspace)
    assert.match(bootstrap.memory.curated.global.content, /budgetChars=600/)
    assert.match(bootstrap.memory.curated.global.content, /## operator-rule/)
    assert.match(bootstrap.memory.curated.workspace.content, /## workspace-rule/)
  })
})

test('accepted memory candidate can apply into curated workspace memory with provenance', async () => {
  await withCuratedService(async ({ service }) => {
    service.upsertWorkspace({ id: 'ws-candidate', title: 'Candidate Workspace', paths: ['/tmp/candidate-ws'] })
    const candidate = await service.createMemoryCandidateAsync({
      source: 'operator',
      workspaceId: 'ws-candidate',
      scope: 'workspace',
      candidateType: 'preference',
      summary: 'Prefer concise bootstrap memory.',
      metadata: {
        curatedTarget: {
          scope: 'workspace',
          projectPath: '/tmp/candidate-ws',
          key: 'bootstrap-budget',
          topic: 'memory'
        }
      }
    })

    const accepted = await service.updateMemoryCandidateAsync(candidate.id, {
      status: 'accepted',
      decidedBy: 'operator'
    })

    const appliedPath = accepted.appliedMemoryRefs?.[0] || ''
    assert.match(appliedPath, /^memory\/curated\/workspace\//)
    assert.equal((accepted.metadata?.curatedApplied as any)?.path, appliedPath)

    const bootstrap = await service.workspaceBootstrap('ws-candidate', undefined, { sections: ['workspace', 'preferences'] })
    const curated = bootstrap?.memory?.curated?.workspace
    assert.ok(curated)
    assert.match(curated.content, /## bootstrap-budget/)
    assert.match(curated.content, /sourceType=memory_candidate/)
    assert.match(curated.content, new RegExp(candidate.id))
  })
})

test('over-budget curated target leaves candidate reviewable', async () => {
  await withCuratedService(async ({ service }) => {
    service.upsertWorkspace({ id: 'ws-over-budget', title: 'Over Budget Workspace', paths: ['/tmp/over-budget-ws'] })
    service.upsertCuratedMemory({
      scope: 'workspace',
      projectPath: '/tmp/over-budget-ws',
      key: 'existing',
      value: 'x'.repeat(250)
    })
    const candidate = await service.createMemoryCandidateAsync({
      source: 'operator',
      workspaceId: 'ws-over-budget',
      scope: 'workspace',
      candidateType: 'preference',
      summary: 'y'.repeat(450),
      metadata: {
        curatedTarget: {
          scope: 'workspace',
          projectPath: '/tmp/over-budget-ws',
          key: 'new-large-entry'
        }
      }
    })

    await assert.rejects(
      service.updateMemoryCandidateAsync(candidate.id, {
        status: 'accepted',
        decidedBy: 'operator'
      }),
      /Curated memory budget exceeded/
    )

    const stillCandidate = await service.getMemoryCandidateAsync(candidate.id)
    assert.equal(stillCandidate?.status, 'candidate')
    assert.equal(stillCandidate?.appliedMemoryRefs, undefined)
  })
})
