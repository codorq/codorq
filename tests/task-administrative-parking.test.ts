import test from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { setTaskAdministrativeParkingAsync } from '../src/core/task-administrative-parking.js'
import type { TaskAdministrativeParkingDeps } from '../src/core/task-administrative-parking.js'

function fixture() {
  const db = new Database(':memory:')
  db.exec('CREATE TABLE task_lists (id TEXT PRIMARY KEY, metadata_json TEXT)')
  db.exec('CREATE TABLE tasks (id TEXT PRIMARY KEY, list_id TEXT NOT NULL, release_execution TEXT, updated_at TEXT NOT NULL, metadata_json TEXT)')
  db.prepare('INSERT INTO task_lists (id, metadata_json) VALUES (?, ?)').run('work::workspace-ws-1', JSON.stringify({ namespace: 'work' }))
  db.prepare('INSERT INTO tasks (id, list_id, release_execution, updated_at, metadata_json) VALUES (?, ?, ?, ?, ?)').run('task-1', 'work::workspace-ws-1', 'inherit', 'updated', JSON.stringify({ workspaceId: 'ws-1' }))
  const task = {
    id: 'task-1', listId: 'work::workspace-ws-1', title: 'held candidate', status: 'ready_for_qa',
    priority: 1, complexity: 2, createdAt: 'created', updatedAt: 'updated', releaseExecution: 'inherit',
    metadata: { workspaceId: 'ws-1', assignedAgentId: 'stale-agent', reviewedCandidate: { incomplete: true } }
  }
  const events: Array<Record<string, unknown>> = []
  const agent = { id: 'lead-1', workspaceId: 'ws-1', displayName: 'Lead', status: 'active', roles: ['lead'], isLead: true }
  const deps: TaskAdministrativeParkingDeps = {
    adapter: { engine: 'sqlite', requireSqlite: () => db } as any,
    namespace: 'work',
    verifiedOperator: false,
    verifiedActorAgentId: 'lead-1',
    getTaskByIdAsync: async id => id === task.id ? task as any : null,
    getTaskListAsync: async id => id === 'work::workspace-ws-1' ? { id, metadata: { namespace: 'work' } } : null,
    getAgentInstanceByIdAsync: async id => id === agent.id ? agent as any : null,
    getWorkspaceByIdAsync: async id => id === 'ws-1' ? { id: 'ws-1', leadAgentId: 'lead-1' } as any : null,
    insertTaskEvent: (listId, taskId, eventType, actorAgent, payload, actorAgentId) => events.push({ listId, taskId, eventType, actorAgent, payload, actorAgentId }),
    insertTaskEventAsync: async () => { throw new Error('sqlite path should use the transactional sync event writer') },
    invalidateCaches: () => {}
  }
  return { db, task, deps, events }
}

test('verified workspace lead parks stale or incomplete task without changing its stage or evidence', async () => {
  const { db, task, deps, events } = fixture()
  const before = structuredClone(task)
  const receipt = await setTaskAdministrativeParkingAsync(deps, { taskId: task.id, workspaceId: 'ws-1', expectedVersion: 'updated', action: 'park', actorAgentId: 'lead-1' })
  assert.deepEqual(receipt, { taskId: 'task-1', workspaceId: 'ws-1', releaseExecution: 'hold', changed: true })
  assert.deepEqual({ ...task, releaseExecution: 'hold' }, { ...before, releaseExecution: 'hold' })
  assert.equal((db.prepare('SELECT release_execution AS value FROM tasks WHERE id = ?').get('task-1') as { value?: string } | undefined)?.value, 'hold')
  assert.equal(events.length, 1)
  assert.equal(events[0].eventType, 'task_administrative_parked')
  assert.deepEqual(events[0].payload && (events[0].payload as any).policy, 'release_execution')
  db.close()
})

test('ordinary, spoofed, cross-workspace actors and foreign scope are refused without writes', async () => {
  for (const scenario of [
    { id: undefined, workspaceId: 'ws-1', expected: /TASK_PARK_UNBOUND_ACTOR/ },
    { id: 'lead-1', workspaceId: 'ws-1', expected: /TASK_PARK_UNBOUND_ACTOR/ },
    { id: 'worker-1', workspaceId: 'ws-1', expected: /TASK_PARK_AUTHORITY_REQUIRED/ },
    { id: 'lead-1', workspaceId: 'other-ws', expected: /TASK_PARK_SCOPE_MISMATCH/ }
  ]) {
    const { db, deps, events } = fixture()
    if (scenario.id === 'lead-1') deps.verifiedActorAgentId = 'worker-1'
    if (scenario.id === 'worker-1') {
      deps.verifiedActorAgentId = 'worker-1'
      deps.getAgentInstanceByIdAsync = async id => id === 'worker-1' ? { id, workspaceId: 'ws-1', displayName: 'Worker', status: 'active', roles: ['dev'] } as any : null
    }
    await assert.rejects(setTaskAdministrativeParkingAsync(deps, {
      taskId: 'task-1', workspaceId: scenario.workspaceId, expectedVersion: 'updated', action: 'park', actorAgentId: scenario.id
    }), scenario.expected)
    assert.equal((db.prepare('SELECT release_execution AS value FROM tasks WHERE id = ?').get('task-1') as { value?: string } | undefined)?.value, 'inherit')
    assert.equal(events.length, 0)
    db.close()
  }
})

test('unparking requires the same verified workspace lead and audits only the policy reversal', async () => {
  const { db, deps, events } = fixture()
  db.prepare('UPDATE tasks SET release_execution = ? WHERE id = ?').run('hold', 'task-1')
  const task = await deps.getTaskByIdAsync('task-1')
  if (task) task.releaseExecution = 'hold'
  const receipt = await setTaskAdministrativeParkingAsync(deps, { taskId: 'task-1', workspaceId: 'ws-1', expectedVersion: 'updated', action: 'unpark', actorAgentId: 'lead-1' })
  assert.equal(receipt.releaseExecution, 'inherit')
  assert.equal(events.length, 1)
  assert.equal(events[0].eventType, 'task_administrative_unparked')
  assert.deepEqual(events[0].payload && (events[0].payload as any).from, 'hold')
  db.close()
})

test('an ordinary bound agent cannot clear an administrative hold', async () => {
  const { db, deps, events } = fixture()
  db.prepare('UPDATE tasks SET release_execution = ? WHERE id = ?').run('hold', 'task-1')
  const task = await deps.getTaskByIdAsync('task-1')
  if (task) task.releaseExecution = 'hold'
  deps.verifiedActorAgentId = 'worker-1'
  deps.getAgentInstanceByIdAsync = async id => id === 'worker-1'
    ? { id, workspaceId: 'ws-1', displayName: 'Worker', status: 'active', roles: ['dev'] } as any
    : null
  await assert.rejects(setTaskAdministrativeParkingAsync(deps, {
    taskId: 'task-1', workspaceId: 'ws-1', expectedVersion: 'updated', action: 'unpark', actorAgentId: 'worker-1'
  }), /TASK_PARK_AUTHORITY_REQUIRED/)
  assert.equal((db.prepare('SELECT release_execution AS value FROM tasks WHERE id = ?').get('task-1') as { value?: string } | undefined)?.value, 'hold')
  assert.equal(events.length, 0)
  db.close()
})

test('the trusted operator boundary can park without a caller-supplied agent identity', async () => {
  const { db, deps, events } = fixture()
  deps.verifiedOperator = true
  deps.verifiedActorAgentId = undefined
  const receipt = await setTaskAdministrativeParkingAsync(deps, { taskId: 'task-1', workspaceId: 'ws-1', expectedVersion: 'updated', action: 'park' })
  assert.equal(receipt.releaseExecution, 'hold')
  assert.equal(events.length, 1)
  assert.equal((events[0].payload as any).authority, 'operator')
  db.close()
})

test('same-workspace foreign task/list namespaces are refused for park and unpark', async () => {
  for (const action of ['park', 'unpark'] as const) {
    const { db, task, deps, events } = fixture()
    task.listId = 'private::workspace-ws-1'
    if (action === 'unpark') {
      task.releaseExecution = 'hold'
      db.prepare('UPDATE tasks SET release_execution = ? WHERE id = ?').run('hold', task.id)
    }
    deps.getTaskByIdAsync = async () => task as any
    deps.getTaskListAsync = async id => ({ id, metadata: { namespace: 'private' } })
    await assert.rejects(setTaskAdministrativeParkingAsync(deps, {
      taskId: task.id, workspaceId: 'ws-1', expectedVersion: 'updated', action, actorAgentId: 'lead-1'
    }), /TASK_PARK_NAMESPACE_MISMATCH/)
    assert.equal((db.prepare('SELECT release_execution AS value FROM tasks WHERE id = ?').get(task.id) as { value?: string } | undefined)?.value, action === 'park' ? 'inherit' : 'hold')
    assert.equal(events.length, 0)
    db.close()
  }
})

test('foreign task namespace metadata is refused even when the list belongs to this namespace', async () => {
  const { db, task, deps, events } = fixture()
  Object.assign(task.metadata, { namespace: 'private' })
  deps.getTaskByIdAsync = async () => task as any
  await assert.rejects(setTaskAdministrativeParkingAsync(deps, {
    taskId: task.id, workspaceId: 'ws-1', expectedVersion: 'updated', action: 'park', actorAgentId: 'lead-1'
  }), /TASK_PARK_NAMESPACE_MISMATCH/)
  assert.equal((db.prepare('SELECT release_execution AS value FROM tasks WHERE id = ?').get(task.id) as { value?: string } | undefined)?.value, 'inherit')
  assert.equal(events.length, 0)
  db.close()
})

test('foreign namespace introduced after preflight is refused by the transaction re-read', async () => {
  const { db, task, deps, events } = fixture()
  deps.getTaskListAsync = async id => {
    const list = { id, metadata: { namespace: 'work' } }
    db.prepare('UPDATE task_lists SET metadata_json = ? WHERE id = ?').run(JSON.stringify({ namespace: 'private' }), id)
    return list
  }
  await assert.rejects(setTaskAdministrativeParkingAsync(deps, {
    taskId: task.id, workspaceId: 'ws-1', expectedVersion: 'updated', action: 'park', actorAgentId: 'lead-1'
  }), /TASK_PARK_CONFLICT/)
  assert.equal((db.prepare('SELECT release_execution AS value FROM tasks WHERE id = ?').get(task.id) as { value?: string } | undefined)?.value, 'inherit')
  assert.equal(events.length, 0)
  db.close()
})

test('stale expected task versions are refused before a parking write', async () => {
  const { db, deps, events } = fixture()
  await assert.rejects(setTaskAdministrativeParkingAsync(deps, {
    taskId: 'task-1', workspaceId: 'ws-1', expectedVersion: 'older-version', action: 'park', actorAgentId: 'lead-1'
  }), /TASK_PARK_VERSION_CONFLICT/)
  assert.equal((db.prepare('SELECT release_execution AS value FROM tasks WHERE id = ?').get('task-1') as { value?: string } | undefined)?.value, 'inherit')
  assert.equal(events.length, 0)
  db.close()
})
