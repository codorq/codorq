import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { deliverLargePayload } from '../src/mcp/response-budget.js'

function makeTempCacheDir(label: string): string {
  const dir = join('/tmp', `codorq-task-get-envelope-${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  return dir
}

function buildEnvelope(task: any, taskId: string, opts: { cacheDir: string; budget?: number }) {
  const ok = Boolean(task)
  const full = { ok, task }
  const summary = {
    ok,
    taskId: task?.id ?? taskId,
    title: task?.title ?? null,
    status: task?.status ?? null,
    priority: task?.priority ?? null,
    assignedAgentId: task?.metadata?.assignedAgentId ?? task?.metadata?.routing?.assignedAgentId ?? null
  }
  return deliverLargePayload(summary, full, {
    toolName: 'task_get',
    cacheDir: opts.cacheDir,
    budget: opts.budget
  })
}

test('task_get envelope: inline when task fits budget; file-ref under forced low budget with AC2 summary', () => {
  const cacheDirInline = makeTempCacheDir('inline')
  const cacheDirRef = makeTempCacheDir('fileref')
  try {
    const task = {
      id: 'task-1',
      title: 'Demo task',
      status: 'ready',
      priority: 4,
      metadata: { assignedAgentId: 'claude-1' }
    }
    const inline = buildEnvelope(task, 'task-1', { cacheDir: cacheDirInline })
    assert.equal(inline.kind, 'inline')
    if (inline.kind === 'inline') {
      assert.equal(inline.data.ok, true)
      assert.equal(inline.data.task?.id, 'task-1')
    }

    const ref = buildEnvelope(task, 'task-1', { cacheDir: cacheDirRef, budget: 80 })
    assert.equal(ref.kind, 'file-ref')
    if (ref.kind === 'file-ref') {
      assert.equal(ref.summary.ok, true)
      assert.equal(ref.summary.taskId, 'task-1')
      assert.equal(ref.summary.title, 'Demo task')
      assert.equal(ref.summary.status, 'ready')
      assert.equal(ref.summary.priority, 4)
      assert.equal(ref.summary.assignedAgentId, 'claude-1')
      assert.ok(existsSync(ref.cachedPath))
      const disk = JSON.parse(readFileSync(ref.cachedPath, 'utf-8'))
      assert.equal(disk.task.id, 'task-1')
    }

    const missing = buildEnvelope(null, 'task-missing', { cacheDir: cacheDirInline })
    assert.equal(missing.kind, 'inline')
    if (missing.kind === 'inline') {
      assert.equal(missing.data.ok, false)
      assert.equal(missing.data.task, null)
    }
  } finally {
    rmSync(cacheDirInline, { recursive: true, force: true })
    rmSync(cacheDirRef, { recursive: true, force: true })
  }
})
