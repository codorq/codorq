process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTaskAsync as createTaskAsyncCrud } from '../src/core/tasks-crud.js'
import { createTestMemoryDb } from './support/memory-db.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'
import { createPaneCaptureStub } from './support/pane-capture-stub.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'

const providers = new WeakMap<MemoryService, ReturnType<typeof providerProcessFixture>>()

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

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

async function newService() {
  const calls: string[][] = []
  const db = await createTestMemoryDb()
  const provider = providerProcessFixture()
  const claudePane = createPaneCaptureStub({ claudeTargets: true }) // the assignee runs Claude Code
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    wakeInputRecheckDelayMs: 0,
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: (args) => {
      const evidence = provider.evidence(args)
      if (evidence) return evidence
      calls.push([...args])
      if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) return { status: 0, stdout: 'claude\n', stderr: '' }
      return claudePane(args) ?? { status: 0, stdout: '', stderr: '' }
    }
  })
  providers.set(service, provider)
  return { db, service, calls }
}

async function registerBoundAgent(service: MemoryService, wsId: string) {
  const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-dev' })
  providers.get(service)?.declare({ id: '%900001', session: 'tns-codorq-cta', window: 0, index: 1, family: 'claude' })
  await service.startRuntimeSessionAsync({
    workspaceId: wsId, agentId: agent.id, sessionId: 'sess-dev',
    tmuxSessionName: 'tns-codorq-cta', primaryWindowIndex: 0, primaryPaneId: '%900001'
  })
  await service.createTerminalBinding({
    workspaceId: wsId, agentId: agent.id, sessionId: 'sess-dev',
    tmuxSessionName: 'tns-codorq-cta', tmuxWindowIndex: 0, tmuxPaneIndex: 1
  })
  return agent
}

const injected = (calls: string[][]) =>
  calls.some((c) => c.includes('send-keys') || c.includes('paste-buffer') || c.includes('load-buffer'))

const injectionCount = (calls: string[][]) =>
  calls.filter((c) => c.includes('send-keys') || c.includes('paste-buffer') || c.includes('load-buffer')).length

// Regression for task 6ac3aaae: createTaskAsync (the postgres/async path MCP
// task_create uses) must wake an assignee like the sync createTask does. Before
// the fix, a task created already assigned to a live agent never woke it.
test('createTaskAsync wakes an assignee on a ready task (parity with sync createTask)', async () => {
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-cta-wake'
    service.upsertWorkspace({ id: wsId, title: 'createTaskAsync wake', paths: ['/tmp/ws-cta-wake'] })
    const dev = await registerBoundAgent(service, wsId)
    calls.length = 0

    const task = await service.createTaskAsync({
      listId: `work::workspace-${wsId}`,
      title: 'Async-created assigned task',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], assignedAgentId: dev.id, acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    await tick()

    assert.ok(injected(calls), 'createTaskAsync must deliver a terminal wake to the bound assignee')
    const wakeCountAfterCreate = injectionCount(calls)

    service.updateTask({
      id: task.id,
      actorAgent: 'human',
      metadata: task.metadata
    })
    await tick()

    assert.equal(
      injectionCount(calls),
      wakeCountAfterCreate,
      'an immediate update must not inject a duplicate wake for the same task'
    )
  } finally {
    await db.close()
  }
})

test('createTaskAsync postgres branch awaits assigned and role-ready wakes', async () => {
  const queries: string[] = []
  const wakeReasons: string[] = []
  const agent = {
    id: 'agent-async-wake',
    workspaceId: 'ws-async-postgres',
    family: 'claude',
    roles: ['dev'],
    status: 'active',
    displayName: 'cl-codorq-test',
    operatorLabel: 'cl-codorq-test',
    isLead: false,
    createdAt: '2026-07-10T00:00:00.000Z',
    updatedAt: '2026-07-10T00:00:00.000Z'
  }
  const task = {
    id: 'task-async-postgres',
    listId: 'work::workspace-ws-async-postgres',
    title: 'Async Postgres task',
    status: 'ready' as const,
    priority: 1,
    complexity: 1,
    createdAt: '2026-07-10T00:00:00.000Z',
    updatedAt: '2026-07-10T00:00:00.000Z',
    metadata: {
      workspaceId: 'ws-async-postgres',
      requiredRoles: ['dev'],
      assignedAgentId: agent.id,
      acceptanceCriteria: ['AC'],
      testPlan: ['TP']
    }
  }
  const pool = {
    query: async (text: string) => {
      queries.push(text)
      return { rows: [], rowCount: 1 }
    }
  }
  const deps = {
    db: null,
    options: { namespace: 'work' },
    getAdapter: () => ({ engine: 'postgres', requirePostgres: () => pool }),
    getAgentInstanceByIdAsync: async () => agent,
    getTaskByIdAsync: async () => task,
    getTaskListAsync: async () => null,
    validateTaskAssignmentAsync: async () => {},
    validateTaskExecutionActorAsync: async () => {},
    ensureTaskExecutabilityForStatus: () => {},
    syncSummaryWorkflowStateFromTaskAsync: async () => {},
    insertTaskEventAsync: async () => {},
    maybeEmitTaskAssignmentInstructionAsync: async () => {},
    writeTaskFileMirrorsForTaskAsync: async () => {},
    maybeWakeAssignedAgentForTaskAsync: async (_task: unknown, reason: string) => {
      wakeReasons.push(`assigned:${reason}`)
    },
    maybeWakeRoleReadyAgentForTaskAsync: async (_task: unknown, reason: string) => {
      wakeReasons.push(`role:${reason}`)
    },
    invalidateCaches: () => {},
    publishLiveEvent: () => {},
    logEvent: () => {}
  } as any

  const created = await createTaskAsyncCrud(deps, {
    id: task.id,
    listId: task.listId,
    title: task.title,
    status: task.status,
    actorAgent: 'human',
    metadata: task.metadata
  })

  assert.equal(created.id, task.id)
  assert.ok(queries.some((query) => /INSERT INTO tasks/.test(query)), 'expected async task insert')
  assert.deepEqual(wakeReasons, ['assigned:task_created', 'role:task_created'])
})
