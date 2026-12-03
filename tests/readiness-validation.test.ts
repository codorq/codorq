import test from 'node:test'
import assert from 'node:assert/strict'
import { validateTaskReadiness } from '../web/src/tasks/readinessValidation.js'
import type { TaskNode } from '../web/src/types.js'

function task(overrides: Partial<TaskNode> = {}): TaskNode {
  return {
    id: '11111111-1111-1111-1111-111111111111',
    listId: 'work::workspace-alpha',
    title: 'Example task',
    description: 'A detailed scope description for the task.',
    status: 'draft',
    priority: 1,
    complexity: 2,
    createdAt: '2026-09-01T00:00:00.000Z',
    updatedAt: '2026-09-01T00:00:00.000Z',
    dependsOn: [],
    blockedBy: [],
    isReady: false,
    metadata: {
      acceptanceCriteria: ['AC1: Feature works properly', 'AC2: Unit tests pass'],
      testPlan: ['Run unit tests', 'Verify edge cases'],
      requiredRoles: ['dev']
    },
    ...overrides
  } as TaskNode
}

test('validateTaskReadiness passes when all 8 criteria are met', () => {
  const t = task()
  const result = validateTaskReadiness(t)
  assert.equal(result.isReady, true)
  assert.equal(result.issues.length, 8)
  assert.ok(result.issues.every((i) => i.valid))
})

test('validateTaskReadiness reports missing scope description', () => {
  const t = task({ description: '' })
  const result = validateTaskReadiness(t)
  assert.equal(result.isReady, false)
  const scopeIssue = result.issues.find((i) => i.field === 'scope')
  assert.equal(scopeIssue?.valid, false)
  assert.equal(scopeIssue?.message, 'Missing scope description')
})

test('validateTaskReadiness reports missing acceptance criteria', () => {
  const t = task({ metadata: { testPlan: ['test'], requiredRoles: ['dev'] } })
  const result = validateTaskReadiness(t)
  assert.equal(result.isReady, false)
  const acIssue = result.issues.find((i) => i.field === 'acceptanceCriteria')
  assert.equal(acIssue?.valid, false)
})

test('validateTaskReadiness reports missing test plan', () => {
  const t = task({ metadata: { acceptanceCriteria: ['ac'], requiredRoles: ['dev'] } })
  const result = validateTaskReadiness(t)
  assert.equal(result.isReady, false)
  const testIssue = result.issues.find((i) => i.field === 'testPlan')
  assert.equal(testIssue?.valid, false)
})

test('validateTaskReadiness reports missing or invalid priority and complexity', () => {
  const t = task({ priority: undefined as unknown as number, complexity: -1 })
  const result = validateTaskReadiness(t)
  assert.equal(result.isReady, false)
  const prioIssue = result.issues.find((i) => i.field === 'priority')
  assert.equal(prioIssue?.valid, false)
  const compIssue = result.issues.find((i) => i.field === 'complexity')
  assert.equal(compIssue?.valid, false)
})

test('validateTaskReadiness reports missing roles when no capabilities or assignee present', () => {
  const t = task({ metadata: { acceptanceCriteria: ['ac'], testPlan: ['test'] } })
  const result = validateTaskReadiness(t)
  assert.equal(result.isReady, false)
  const roleIssue = result.issues.find((i) => i.field === 'rolesOrCapabilities')
  assert.equal(roleIssue?.valid, false)
})

test('validateTaskReadiness accepts assignee as role fulfillment', () => {
  const t = task({
    ownerAgent: 'codex',
    metadata: { acceptanceCriteria: ['ac'], testPlan: ['test'] }
  })
  const result = validateTaskReadiness(t)
  const roleIssue = result.issues.find((i) => i.field === 'rolesOrCapabilities')
  assert.equal(roleIssue?.valid, true)
})

test('validateTaskReadiness reports invalid container status when parent is cancelled or draft', () => {
  const parent = task({ id: 'parent-1', title: 'Parent Epic', status: 'cancelled' })
  const child = task({
    id: 'child-1',
    metadata: {
      summaryTaskId: 'parent-1',
      acceptanceCriteria: ['ac'],
      testPlan: ['test'],
      requiredRoles: ['dev']
    }
  })
  const result = validateTaskReadiness(child, [parent, child])
  assert.equal(result.isReady, false)
  const containerIssue = result.issues.find((i) => i.field === 'containerStatus')
  assert.equal(containerIssue?.valid, false)
  assert.match(containerIssue?.message || '', /cancelled/)
})

test('validateTaskReadiness reports dependency issues when blockedBy incomplete tasks', () => {
  const blocker = task({ id: 'blocker-1', title: 'Blocking task', status: 'in_progress' })
  const blocked = task({
    id: 'blocked-1',
    blockedBy: ['blocker-1']
  })
  const result = validateTaskReadiness(blocked, [blocker, blocked])
  assert.equal(result.isReady, false)
  const depIssue = result.issues.find((i) => i.field === 'dependencies')
  assert.equal(depIssue?.valid, false)
  assert.match(depIssue?.message || '', /Blocking task/)
})
