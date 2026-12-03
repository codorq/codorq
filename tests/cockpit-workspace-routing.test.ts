import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  normalizeWorkspaceId,
  resolveTaskInspectorWorkspaceId,
  resolveTaskSelectionWorkspaceId,
  workspaceIdFromTopic
} from '../web/src/cockpit/workspace-routing.js'

test('cockpit workspace routing treats all-workspaces scope as unscoped', () => {
  assert.equal(normalizeWorkspaceId('all'), undefined)
  assert.equal(normalizeWorkspaceId(undefined), undefined)
  assert.equal(normalizeWorkspaceId(' ws-real '), 'ws-real')
})

test('operator feed task selections preserve real workspace ids from workspace topics', () => {
  assert.equal(resolveTaskSelectionWorkspaceId(undefined, 'workspace/ws-real/blocker'), 'ws-real')
  assert.equal(resolveTaskSelectionWorkspaceId('all', 'workspace/ws-real/blocker'), 'ws-real')
  assert.equal(resolveTaskSelectionWorkspaceId('ws-scope', 'workspace/ws-real/blocker'), 'ws-scope')
  assert.equal(resolveTaskSelectionWorkspaceId(undefined, 'global/status'), undefined)
  assert.equal(workspaceIdFromTopic('workspace/all/status'), undefined)
})

test('task inspector falls back to task metadata workspace when selected workspace is absent or all', () => {
  assert.equal(resolveTaskInspectorWorkspaceId(undefined, 'ws-task'), 'ws-task')
  assert.equal(resolveTaskInspectorWorkspaceId('all', 'ws-task'), 'ws-task')
  assert.equal(resolveTaskInspectorWorkspaceId('ws-selected', 'ws-task'), 'ws-selected')
  assert.equal(resolveTaskInspectorWorkspaceId('all', undefined), undefined)
})
