import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { JIRA_IN_PROGRESS_SYNC_ENV_VAR, loadConfig } from '../src/config.js'
import {
  extractJiraTicketReference,
  isJiraIssueReference,
  normalizeJiraSyncOutcome,
  withNormalizedJiraSyncOutcome
} from '../src/core/jira-sync.js'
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

async function newService(jiraInProgressSyncEnabled?: boolean) {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    jiraInProgressSyncEnabled,
    tmuxRunner: () => ({ status: 0, stdout: '', stderr: '' })
  } as any)
  return { db, service }
}

function seedTask(service: MemoryService, wsId: string, metadata: Record<string, unknown> = {}) {
  return service.createTask({
    listId: `work::workspace-${wsId}`,
    title: 'Task under Jira sync',
    status: 'ready',
    metadata: {
      workspaceId: wsId,
      requiredRoles: ['dev'],
      acceptanceCriteria: ['a'],
      testPlan: ['b'],
      ...metadata
    }
  })
}

async function movedToInProgress(jiraEnabled: boolean | undefined, taskMetadata: Record<string, unknown>) {
  const { db, service } = await newService(jiraEnabled)
  const wsId = 'ws-jira-sync'
  service.upsertWorkspace({ id: wsId, title: 'Jira sync', paths: ['/tmp/ws-jira-sync'] })
  const dev = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['dev'] })
  const task = seedTask(service, wsId, taskMetadata)
  const updated = service.updateTask({
    id: task.id,
    status: 'in_progress',
    actorAgentId: dev.id,
    actorAgent: 'codex',
    metadata: { assignedAgentId: dev.id }
  })
  return { db, service, dev, task: updated }
}

// The env flag is the persistence mechanism and must default to off.
test('the Jira sync flag defaults to false and accepts explicit true/false', () => {
  const original = process.env[JIRA_IN_PROGRESS_SYNC_ENV_VAR]
  try {
    delete process.env[JIRA_IN_PROGRESS_SYNC_ENV_VAR]
    assert.equal(loadConfig().jiraInProgressSyncEnabled, false, 'opt-in must be off by default')

    process.env[JIRA_IN_PROGRESS_SYNC_ENV_VAR] = 'true'
    assert.equal(loadConfig().jiraInProgressSyncEnabled, true)

    process.env[JIRA_IN_PROGRESS_SYNC_ENV_VAR] = 'false'
    assert.equal(loadConfig().jiraInProgressSyncEnabled, false)
  } finally {
    if (original === undefined) delete process.env[JIRA_IN_PROGRESS_SYNC_ENV_VAR]
    else process.env[JIRA_IN_PROGRESS_SYNC_ENV_VAR] = original
  }
})

test('with the flag disabled a Jira-referenced task transitions exactly as before', async () => {
  const { db, task } = await movedToInProgress(false, { jiraTicket: 'PROJ-42' })
  try {
    assert.equal(task.status, 'in_progress')
    assert.equal(task.metadata?.jiraSync, undefined, 'no synchronization requirement may be written while off')
  } finally {
    await db.close()
  }
})

test('with the flag enabled but no Jira reference nothing is requested', async () => {
  const { db, task } = await movedToInProgress(true, { primaryRef: 'https://github.com/acme/repo/issues/12' })
  try {
    assert.equal(task.status, 'in_progress')
    assert.equal(task.metadata?.jiraSync, undefined, 'a non-Jira tracker reference must not trigger the opt-in')
  } finally {
    await db.close()
  }
})

test('with the flag enabled a Jira-referenced transition records a structured requirement', async () => {
  const { db, dev, task } = await movedToInProgress(true, { jiraTicket: 'PROJ-42' })
  try {
    const jiraSync = task.metadata?.jiraSync as any
    assert.ok(jiraSync, 'the requirement must be durable on the task row')
    assert.equal(jiraSync.required, true)
    assert.equal(jiraSync.ticket, 'PROJ-42')
    assert.equal(jiraSync.requestedByAgentId, dev.id)
    assert.ok(jiraSync.requestedAt, 'the requirement is timestamped')
    assert.match(jiraSync.instruction, /In Progress/)
    assert.match(jiraSync.instruction, /never block or roll back/)
    assert.equal(jiraSync.outcome, undefined, 'no outcome exists until the agent reports one')
  } finally {
    await db.close()
  }
})

test('a Jira reference is also read from primaryRef, including a browse URL', async () => {
  const { db, task } = await movedToInProgress(true, { primaryRef: 'https://acme.atlassian.net/browse/PROJ-9' })
  try {
    assert.equal((task.metadata?.jiraSync as any)?.ticket, 'https://acme.atlassian.net/browse/PROJ-9')
  } finally {
    await db.close()
  }
})

for (const status of ['success', 'already_active', 'unavailable', 'failed'] as const) {
  test(`the agent can durably record a ${status} outcome without disturbing the requirement`, async () => {
    const { db, service, dev, task } = await movedToInProgress(true, { jiraTicket: 'PROJ-42' })
    try {
      const updated = service.updateTask({
        id: task.id,
        actorAgentId: dev.id,
        actorAgent: 'codex',
        metadata: { jiraSync: { outcome: { status, detail: 'reported by the agent' } } }
      })
      const jiraSync = updated.metadata?.jiraSync as any
      assert.equal(jiraSync.outcome.status, status)
      assert.equal(jiraSync.outcome.byAgentId, dev.id)
      assert.equal(jiraSync.outcome.detail, 'reported by the agent')
      assert.ok(jiraSync.outcome.at)
      // The partial write must not erase what the transition recorded.
      assert.equal(jiraSync.ticket, 'PROJ-42')
      assert.equal(jiraSync.required, true)
      assert.ok(jiraSync.instruction)
    } finally {
      await db.close()
    }
  })
}

test('an unavailable outcome leaves the Codorq transition intact', async () => {
  const { db, service, dev, task } = await movedToInProgress(true, { jiraTicket: 'PROJ-42' })
  try {
    const updated = service.updateTask({
      id: task.id,
      actorAgentId: dev.id,
      actorAgent: 'codex',
      metadata: { jiraSync: { outcome: { status: 'unavailable', detail: 'no Jira tool in this session' } } }
    })
    assert.equal(updated.status, 'in_progress', 'a Jira outage must never roll back the transition')
    assert.equal((updated.metadata?.jiraSync as any).outcome.status, 'unavailable')
  } finally {
    await db.close()
  }
})

test('a malformed outcome is rejected rather than stored', async () => {
  const { db, service, dev, task } = await movedToInProgress(true, { jiraTicket: 'PROJ-42' })
  try {
    const updated = service.updateTask({
      id: task.id,
      actorAgentId: dev.id,
      actorAgent: 'codex',
      metadata: { jiraSync: { outcome: { status: 'moved-it-i-promise' } } }
    })
    const jiraSync = updated.metadata?.jiraSync as any
    assert.equal(jiraSync.outcome, undefined, 'only the four canonical statuses may be recorded')
    assert.equal(jiraSync.ticket, 'PROJ-42', 'and the requirement itself survives the rejected write')
  } finally {
    await db.close()
  }
})

test('reference detection accepts Jira keys and browse URLs and rejects other trackers', () => {
  assert.equal(isJiraIssueReference('PROJ-42'), true)
  assert.equal(isJiraIssueReference('https://acme.atlassian.net/browse/PROJ-42'), true)
  assert.equal(isJiraIssueReference('https://github.com/acme/repo/issues/42'), false)
  assert.equal(isJiraIssueReference('proj-42'), false)
  assert.equal(isJiraIssueReference(''), false)
  assert.equal(isJiraIssueReference(undefined), false)

  assert.equal(extractJiraTicketReference({ jiraTicket: 'PROJ-1', primaryRef: 'PROJ-2' }), 'PROJ-1', 'explicit jiraTicket wins')
  assert.equal(extractJiraTicketReference({ relatedRefs: ['nope', 'PROJ-3'] }), 'PROJ-3')
  assert.equal(extractJiraTicketReference({}), null)
})

test('normalizeJiraSyncOutcome fills defaults and refuses unknown shapes', () => {
  const now = '2026-08-28T10:00:00.000Z'
  assert.deepEqual(
    normalizeJiraSyncOutcome({ status: 'success' }, { now, actorAgentId: 'agent-1' }),
    { status: 'success', at: now, byAgentId: 'agent-1' }
  )
  assert.equal(normalizeJiraSyncOutcome({ status: 'nope' }, { now }), null)
  assert.equal(normalizeJiraSyncOutcome('success', { now }), null)
  assert.equal(normalizeJiraSyncOutcome(null, { now }), null)

  // Metadata without an outcome key is returned untouched.
  const untouched = { jiraSync: { required: true, ticket: 'PROJ-1' } }
  assert.equal(withNormalizedJiraSyncOutcome(untouched, { now }), untouched)
})
