import type { TaskNode } from '../types.js'

export interface ReadinessValidationIssue {
  field: 'scope' | 'acceptanceCriteria' | 'testPlan' | 'priority' | 'complexity' | 'rolesOrCapabilities' | 'containerStatus' | 'dependencies'
  label: string
  message: string
  valid: boolean
}

export interface ReadinessValidationResult {
  isReady: boolean
  issues: ReadinessValidationIssue[]
}

/**
 * Draft -> Ready validation (AC5): separate from release allocation and reports
 * missing scope, AC, tests, priority, complexity, roles/capabilities, container status,
 * or dependency issues.
 */
export function validateTaskReadiness(task: TaskNode, allTasks: TaskNode[] = []): ReadinessValidationResult {
  const metadata = (task.metadata ?? {}) as Record<string, unknown>
  const scopeValid = Boolean(task.description && task.description.trim().length > 0)
  const acList = Array.isArray(metadata.acceptanceCriteria)
    ? (metadata.acceptanceCriteria as unknown[]).map(String).filter(Boolean)
    : []
  const acValid = acList.length > 0
  const testsList = Array.isArray(metadata.testPlan)
    ? (metadata.testPlan as unknown[]).map(String).filter(Boolean)
    : []
  const testsValid = testsList.length > 0
  const priorityValid = typeof task.priority === 'number' && task.priority >= 0 && task.priority <= 4
  const complexityValid = typeof task.complexity === 'number' && task.complexity >= 0

  const requiredRoles = Array.isArray(metadata.requiredRoles) ? metadata.requiredRoles.filter(Boolean) : []
  const requiredCapabilities = Array.isArray(metadata.requiredCapabilities) ? metadata.requiredCapabilities.filter(Boolean) : []
  const hasAssignee = Boolean(metadata.assignedAgentId) || Boolean(task.ownerAgent)
  const rolesValid = requiredRoles.length > 0 || requiredCapabilities.length > 0 || hasAssignee

  // Container status
  let containerValid = true
  let containerMessage = 'Container status is valid'
  const summaryTaskId = typeof metadata.summaryTaskId === 'string'
    ? metadata.summaryTaskId
    : (typeof metadata.parentSummaryTaskId === 'string' ? metadata.parentSummaryTaskId : undefined)
  if (summaryTaskId) {
    const parent = allTasks.find((candidate) => candidate.id === summaryTaskId)
    if (parent) {
      if (parent.status === 'cancelled') {
        containerValid = false
        containerMessage = `Parent container "${parent.title}" is cancelled`
      } else if (parent.status === 'draft') {
        containerValid = false
        containerMessage = `Parent container "${parent.title}" is still in draft`
      }
    }
  }

  // Dependency issues
  let dependenciesValid = true
  let depMessage = 'Dependencies are valid'
  const blockedBy = Array.isArray(task.blockedBy) ? task.blockedBy : []
  if (blockedBy.length > 0) {
    const blockingTasks = allTasks.filter((candidate) => blockedBy.includes(candidate.id) && candidate.status !== 'done')
    if (blockingTasks.length > 0) {
      dependenciesValid = false
      depMessage = `Blocked by ${blockingTasks.length} incomplete task(s): ${blockingTasks.map((candidate) => candidate.title).join(', ')}`
    }
  }

  const issues: ReadinessValidationIssue[] = [
    { field: 'scope', label: 'Scope / Description', valid: scopeValid, message: scopeValid ? 'Description provided' : 'Missing scope description' },
    { field: 'acceptanceCriteria', label: 'Acceptance Criteria', valid: acValid, message: acValid ? `${acList.length} criteria defined` : 'Missing acceptance criteria' },
    { field: 'testPlan', label: 'Test Plan', valid: testsValid, message: testsValid ? `${testsList.length} test plan items defined` : 'Missing test plan' },
    { field: 'priority', label: 'Priority', valid: priorityValid, message: priorityValid ? `Priority P${task.priority}` : 'Missing or invalid priority (0..4)' },
    { field: 'complexity', label: 'Complexity', valid: complexityValid, message: complexityValid ? `Complexity ${task.complexity}` : 'Missing or invalid complexity' },
    { field: 'rolesOrCapabilities', label: 'Roles / Capabilities', valid: rolesValid, message: rolesValid ? 'Required roles or assignment set' : 'Missing required roles or assignment' },
    { field: 'containerStatus', label: 'Container Status', valid: containerValid, message: containerMessage },
    { field: 'dependencies', label: 'Dependencies', valid: dependenciesValid, message: depMessage }
  ]

  return {
    isReady: issues.every((item) => item.valid),
    issues
  }
}
