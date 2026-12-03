import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/core/service.js'
import { startWebServer } from '../src/web/server.js'
import { createTestMemoryDb } from './support/memory-db.js'

test('the local operator route authorizes and audits a downgrade, while cross-origin writes are refused', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-web-floor-'))
  const env = { NODE_ENV: 'test', CODORQ_DIR: dataDir, CODORQ_DB_ENGINE: 'sqlite', CODORQ_NAMESPACE: 'work', CODORQ_EVENTS_ENABLED: 'false', CODORQ_LOGGING_ENABLED: 'false', CODORQ_LOGGING_CONSOLE: 'false', CODORQ_WATCH_ENABLED: 'false', CODORQ_SEMANTIC_ENABLED: 'false' }
  const backup = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]))
  Object.assign(process.env, env)
  const db = await createTestMemoryDb({ dataDir, dbPath: join(dataDir, 'memory.db') })
  const service = new MemoryService(db, { namespace: 'work' } as any)
  let runtime: Awaited<ReturnType<typeof startWebServer>> | undefined
  try {
    await service.upsertWorkspaceAsync({ id: 'ws-web-floor', title: 'Operator', paths: [dataDir] })
    const task = await service.createTaskAsync({ listId: 'work::workspace-ws-web-floor', title: 'P0 floor', status: 'draft', priority: 0, complexity: 5, metadata: { workspaceId: 'ws-web-floor' } })
    runtime = await startWebServer({ host: '127.0.0.1', port: 0, frontendDistDir: join(process.cwd(), 'web', 'dist') })
    const base = `http://${runtime.host}:${runtime.port}`
    const request = (origin: string) => fetch(`${base}/api/tasks/update`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify({ id: task.id, complexity: 3 }) })
    const denied = await request('https://untrusted.example')
    assert.equal(denied.status, 403)
    assert.equal((await service.getTaskByIdAsync(task.id))?.complexity, 5)
    const allowed = await request(base)
    assert.equal(allowed.status, 200, await allowed.text())
    assert.equal((await service.getTaskByIdAsync(task.id))?.complexity, 3)
    const events = service.listTaskEvents(task.listId, 20)
    assert.match(JSON.stringify(events), /operator:web/)
  } finally {
    runtime?.close()
    await db.close()
    for (const [key, value] of Object.entries(backup)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(dataDir, { recursive: true, force: true })
  }
})
