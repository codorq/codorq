import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { MemoryService } from '../src/core/service.js'
import { startWebServer } from '../src/web/server.js'
import { completionPolicyChanges, readCompletionDraft } from '../web/src/tasks/taskCompletion.js'
import { createTestMemoryDb, buildTestMemoryConfig } from './support/memory-db.js'

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close((error) => error ? reject(error) : resolve(port))
    })
  })
}

async function verifyOperatorRoute(engine: 'sqlite' | 'postgres'): Promise<void> {
  const dataDir = mkdtempSync(join(tmpdir(), `codorq-policy-route-${engine}-`))
  const envNames = ['CODORQ_DB_ENGINE', 'CODORQ_DIR', 'CODORQ_NAMESPACE', 'NODE_ENV', 'CODORQ_WATCH_ENABLED', 'CODORQ_SEMANTIC_ENABLED']
  const original = new Map(envNames.map((name) => [name, process.env[name]]))
  process.env.CODORQ_DB_ENGINE = engine
  process.env.CODORQ_DIR = dataDir
  process.env.CODORQ_NAMESPACE = 'work'
  process.env.NODE_ENV = 'test'
  process.env.CODORQ_WATCH_ENABLED = 'false'
  process.env.CODORQ_SEMANTIC_ENABLED = 'false'

  let db: Awaited<ReturnType<typeof createTestMemoryDb>> | undefined
  let runtime: Awaited<ReturnType<typeof startWebServer>> | undefined
  try {
    db = await createTestMemoryDb({ dbEngine: engine, dataDir, dbPath: join(dataDir, 'memory.db') })
    const service = new MemoryService(db, { ...buildTestMemoryConfig({ dbEngine: engine, dataDir, dbPath: join(dataDir, 'memory.db') }), schedulerDisabled: true })
    const workspaceId = `ws-policy-route-${engine}-${randomUUID().slice(0, 8)}`
    const listId = `work::workspace-${workspaceId}`
    await service.upsertWorkspaceAsync({ id: workspaceId, title: workspaceId, paths: [dataDir] })

    const gitTask = await service.createTaskAsync({
      listId,
      title: 'Legacy Git task',
      metadata: { workspaceId, completionPolicy: 'git' }
    })
    const reportTask = await service.createTaskAsync({ listId, title: 'Local report', metadata: { workspaceId } })
    const port = await getFreePort()
    runtime = await startWebServer({ host: '127.0.0.1', port, db, startIdleWakeTimer: false })
    const base = `http://127.0.0.1:${port}`
    const headers = { 'Content-Type': 'application/json', Origin: base }

    const renameResponse = await fetch(`${base}/api/tasks/update`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: gitTask.id, title: 'Renamed Git task', metadata: { ...gitTask.metadata } })
    })
    assert.equal(renameResponse.status, 200, `${engine}: operator rename with an unchanged Git policy`)
    const renamed = await renameResponse.json() as { task?: { title?: string; metadata?: Record<string, unknown> } }
    assert.equal(renamed.task?.title, 'Renamed Git task')
    assert.equal(Object.prototype.hasOwnProperty.call(renamed.task?.metadata ?? {}, 'deliveryPolicy'), false)

    const draft = readCompletionDraft(reportTask.metadata)
    const changes = completionPolicyChanges(reportTask.metadata, { ...draft, completionPolicy: 'non_git' })
    const policyResponse = await fetch(`${base}/api/tasks/update`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: reportTask.id, metadata: { ...reportTask.metadata, ...changes } })
    })
    assert.equal(policyResponse.status, 200, `${engine}: verified operator can set local completion policy`)
    const updated = await policyResponse.json() as { task?: { metadata?: Record<string, unknown> } }
    assert.equal(updated.task?.metadata?.completionPolicy, 'non_git')
    assert.equal(Object.prototype.hasOwnProperty.call(updated.task?.metadata ?? {}, 'deliveryPolicy'), false)

    const untrustedTask = await service.createTaskAsync({ listId, title: 'Untrusted edit', metadata: { workspaceId } })
    await assert.rejects(
      service.updateTaskAsync({ id: untrustedTask.id, metadata: { ...untrustedTask.metadata, completionPolicy: 'non_git' } }),
      /only the lead can set it/
    )
  } finally {
    await runtime?.close()
    await db?.close()
    for (const name of envNames) {
      const value = original.get(name)
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    rmSync(dataDir, { recursive: true, force: true })
  }
}

for (const engine of ['sqlite', 'postgres'] as const) {
  test(`/api/tasks/update preserves untouched completion policy and accepts explicit operator changes (${engine})`, async () => {
    await verifyOperatorRoute(engine)
  })
}
