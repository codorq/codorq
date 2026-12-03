import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const tasksTab = readFileSync(join(repoRoot, 'web/src/TasksTab.tsx'), 'utf-8')

test('Tasks opens the complete list and inspector directly without incomplete subview controls', () => {
  assert.doesNotMatch(tasksTab, /PortfolioView/, 'the incomplete hierarchy view must not be rendered from Tasks')
  assert.doesNotMatch(tasksTab, /task-view-toggle/, 'Tasks must not render redundant Portfolio/List subview controls')
  assert.doesNotMatch(tasksTab, /boardView/, 'Tasks must not retain stale subview selection state')
  assert.match(tasksTab, /<TaskListView\s+tasks=\{visibleTasks\}/, 'the filtered task list remains the direct primary view')
  assert.match(tasksTab, /<TaskInspectorPanel/, 'the task inspector remains paired with the list')
})
