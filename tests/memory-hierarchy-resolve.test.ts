import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveMemoryRowWorkspaceId } from '../src/core/memory.js'
import type { MemoryHierarchyRow } from '../src/core/memory.js'

const row = (projectPath: string | undefined): MemoryHierarchyRow =>
  ({ projectPath } as MemoryHierarchyRow)

const workspaces = [
  { id: 'ws-app', title: 'App', paths: ['/tmp/app', '/tmp/app-extra'] },
  { id: 'ws-lib', title: 'Lib', paths: ['/tmp/lib'] }
]

test('resolveMemoryRowWorkspaceId returns global when the row has no project path', () => {
  assert.equal(resolveMemoryRowWorkspaceId(row(undefined), workspaces), 'global')
})

test('resolveMemoryRowWorkspaceId maps a row to the workspace whose path is a prefix', () => {
  assert.equal(resolveMemoryRowWorkspaceId(row('/tmp/app/src/index.ts'), workspaces), 'ws-app')
  assert.equal(resolveMemoryRowWorkspaceId(row('/tmp/lib/util.ts'), workspaces), 'ws-lib')
  assert.equal(resolveMemoryRowWorkspaceId(row('/tmp/app-extra/x'), workspaces), 'ws-app')
})

test('resolveMemoryRowWorkspaceId falls back to global when no workspace path matches', () => {
  assert.equal(resolveMemoryRowWorkspaceId(row('/tmp/unrelated/file.ts'), workspaces), 'global')
})
