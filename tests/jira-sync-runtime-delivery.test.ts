import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { MemoryDb } from '../src/db/index.js'
import { MemoryService } from '../src/core/service.js'
import { startWebServer } from '../src/web/server.js'
import { buildTaskUpdateReceiptForMcp } from '../src/mcp/payload-compaction.js'
import { partialMemoryConfig } from './support/memory-db.js'
import { partialServiceOptions } from './support/service-options.js'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')

// Finding b0fc035a: an operator could enable the toggle, see GET report enabled:true, and still get
// the old behaviour from every agent transition because MCP runs on a different service instance.
// This reproduces that split: the service below is NOT the one the web server built for itself.
test('toggling through Admin changes the separate MCP service immediately, with no restart', async () => {
  const db = new MemoryDb(partialMemoryConfig({ engine: 'sqlite', dataDir: ':memory:' }))
  await db.init()
  // Deliberately started disabled, exactly as a runtime that booted before the operator toggled.
  const mcpService = new MemoryService(db, partialServiceOptions({ namespace: 'work', jiraInProgressSyncEnabled: false }) as any)
  const runtime = await startWebServer({
    host: '127.0.0.1',
    port: 0,
    db,
    applyRuntimeConfigChange: (change) => mcpService.applyRuntimeConfigChange(change)
  })

  try {
    const wsId = 'ws-jira-split-runtime'
    await mcpService.upsertWorkspaceAsync({ id: wsId, title: 'Split runtime', paths: ['/tmp/ws-jira-split-runtime'] })
    const dev = await mcpService.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['dev'] })
    const makeTask = () => mcpService.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Jira-referenced task',
      status: 'ready',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['a'], testPlan: ['b'], jiraTicket: 'PROJ-77' }
    })
    const claim = (taskId: string) => mcpService.updateTask({
      id: taskId,
      status: 'in_progress',
      actorAgentId: dev.id,
      actorAgent: 'codex',
      metadata: { assignedAgentId: dev.id }
    })

    const beforeToggle = claim(makeTask().id)
    assert.equal(beforeToggle.metadata?.jiraSync, undefined, 'disabled runtime writes nothing')

    const response = await fetch(`http://${runtime.host}:${runtime.port}/api/admin/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jiraInProgressSyncEnabled: true })
    })
    assert.equal((await response.json() as any).config.jiraInProgressSync.enabled, true)

    const afterToggle = claim(makeTask().id)
    assert.ok(afterToggle.metadata?.jiraSync, 'the MCP-side transition must see the toggle without a restart')
    assert.equal((afterToggle.metadata?.jiraSync as any).ticket, 'PROJ-77')
  } finally {
    await runtime.close()
    await db.close()
  }
})

// The behavioural test above wires the callback itself, so it cannot catch `up` forgetting to pass
// it — which is precisely how the reported bug existed. This pins the wiring.
test('the up topology hands Admin config changes to the MCP service', () => {
  const src = readFileSync(join(repoRoot, 'src/index.ts'), 'utf-8')
  const upStart = src.indexOf(".command('up')")
  assert.ok(upStart > 0, 'the up command must exist')
  const upSection = src.slice(upStart, src.indexOf(".command(", upStart + 20))
  assert.match(upSection, /startWebServer\(\{[\s\S]*?applyRuntimeConfigChange:/,
    'up must pass applyRuntimeConfigChange, or the Admin toggle cannot reach the MCP service')
  assert.match(upSection, /service\.applyRuntimeConfigChange\(change\)/)
})

// Finding 738fba8f: a normal claim returns a compact receipt without metadata, and the worker
// contract mandates no second read, so the requirement has to ride on the claim itself.
test('the claim receipt carries the Jira requirement as an explicit action', () => {
  const prior = { id: 't1', status: 'ready', metadata: {} }
  const next = {
    id: 't1',
    status: 'in_progress',
    updatedAt: '2026-08-28T10:00:00.000Z',
    metadata: {
      jiraSync: {
        required: true,
        ticket: 'PROJ-77',
        requestedAt: '2026-08-28T10:00:00.000Z',
        instruction: 'Jira In Progress synchronization is required for PROJ-77.'
      }
    }
  }

  const receipt = buildTaskUpdateReceiptForMcp(prior, next) as any
  assert.ok(receipt.actionRequired, 'the claim response must tell the agent to act')
  assert.equal(receipt.actionRequired.kind, 'jira_in_progress_sync')
  assert.equal(receipt.actionRequired.ticket, 'PROJ-77')
  assert.match(receipt.actionRequired.instruction, /PROJ-77/)
  assert.equal(receipt.actionRequired.reportVia, 'task_update metadata.jiraSync.outcome')
  assert.deepEqual(receipt.actionRequired.outcomeStatuses, ['success', 'already_active', 'unavailable', 'failed'])
})

test('the requirement is announced once, not on every later update', () => {
  const requirement = {
    required: true,
    ticket: 'PROJ-77',
    requestedAt: '2026-08-28T10:00:00.000Z',
    instruction: 'Jira In Progress synchronization is required for PROJ-77.'
  }

  // An unrelated later write that merely carries the same requirement forward.
  const carriedForward = buildTaskUpdateReceiptForMcp(
    { id: 't1', status: 'in_progress', metadata: { jiraSync: requirement } },
    { id: 't1', status: 'in_progress', metadata: { jiraSync: requirement } }
  ) as any
  assert.equal(carriedForward.actionRequired, undefined, 'a repeat must not keep re-asking')

  // Once the agent has reported, the action is done.
  const answered = buildTaskUpdateReceiptForMcp(
    { id: 't1', status: 'in_progress', metadata: { jiraSync: requirement } },
    { id: 't1', status: 'in_progress', metadata: { jiraSync: { ...requirement, outcome: { status: 'success', at: 'x' } } } }
  ) as any
  assert.equal(answered.actionRequired, undefined)

  // And a task with no requirement at all is unaffected.
  const plain = buildTaskUpdateReceiptForMcp({ id: 't1', status: 'ready' }, { id: 't1', status: 'in_progress' }) as any
  assert.equal(plain.actionRequired, undefined)
})

// The runnable contract agents actually read must describe the action, or the receipt is ignored.
// It lives in the MCP skill because that is the skill that owns the receipt contract, and because
// codorq-worker has an enforced startup byte budget with no room left (tests/startup-skill-budget).
test('the MCP skill template documents the actionRequired contract', () => {
  const mcp = readFileSync(join(repoRoot, 'templates/skills/codorq-mcp/SKILL.md'), 'utf-8')
  assert.match(mcp, /actionRequired/, 'the receipt contract must mention it, since it appears only once')
  assert.match(mcp, /jira_in_progress_sync/)
  for (const status of ['success', 'already_active', 'unavailable', 'failed']) {
    assert.match(mcp, new RegExp(status), `the skill must name the ${status} outcome`)
  }
  assert.match(mcp, /never blocks or reverts/i, 'and state that a Jira failure is not destructive')
})
