import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveTaskListId } from '../src/tasks/adapters.js'
import { fixtureHome } from './support/fixture-home.js'

const linuxHome = fixtureHome('linux', 'user')

test('resolveTaskListId: workspaceId takes priority over projectPath and session', () => {
  const listId = resolveTaskListId({
    workspaceId: 'codorq-runtime',
    projectPath: `${linuxHome}/work/codorq`,
    sessionId: 'some-session',
    namespace: 'work'
  })
  assert.equal(listId, 'work::workspace-codorq-runtime')
})

test('resolveTaskListId: explicit listId overrides workspaceId', () => {
  const listId = resolveTaskListId({
    explicitListId: 'work::workspace-custom',
    workspaceId: 'codorq-runtime',
    namespace: 'work'
  })
  assert.equal(listId, 'work::workspace-custom')
})

test('resolveTaskListId: projectPath fallback when no workspaceId', () => {
  const listId = resolveTaskListId({
    projectPath: `${linuxHome}/work/codorq`,
    namespace: 'work',
    env: {}
  })
  assert.equal(listId, 'work::repo-codorq')
})

test('resolveTaskListId: session fallback when no workspaceId or projectPath', () => {
  const listId = resolveTaskListId({
    sessionId: 'abc-123',
    namespace: 'work',
    env: {}
  })
  assert.equal(listId, 'work::session-abc-123')
})

test('resolveTaskListId: defaults to work::default when no context', () => {
  const listId = resolveTaskListId({ namespace: 'work', env: {} })
  assert.equal(listId, 'work::default')
})

test('resolveTaskListId: CODORQ_WORKSPACE_ID env wins over projectPath', () => {
  const listId = resolveTaskListId({
    projectPath: `${linuxHome}/work/codorq`,
    namespace: 'work',
    env: { CODORQ_WORKSPACE_ID: 'env-ws' }
  })
  assert.equal(listId, 'work::workspace-env-ws')
})

test('resolveTaskListId: sanitizes workspaceId special chars', () => {
  const listId = resolveTaskListId({
    workspaceId: 'My Workspace!',
    namespace: 'work',
    env: {}
  })
  assert.equal(listId, 'work::workspace-my-workspace')
})
