import { releaseDeliveryEvidence } from './release-delivery-evidence.js'
import { executableLeaves, hasRecordedDeliveryProof } from '../../../src/core/task-metrics.js'
import type { TaskNode, WorkspaceRecord } from '../types.js'
import { operationalHolds } from './operational-holds.js'
import type { OperationalScopeData } from './report-scope-data.js'

export const REPORT_LANES = ['In progress', 'Ready for review', 'Ready for QA', 'Ready for development', 'Changes required', 'Holds / planning'] as const
export type ReportLane = typeof REPORT_LANES[number]
export type ReportRow = { task: TaskNode; agent: string; next: string }
const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const text = (value: unknown): string | undefined => typeof value === 'string' && value.trim() ? value.trim() : undefined

function laneFor(task: TaskNode): ReportLane | undefined {
  if (['in_progress', 'review_in_progress', 'qa_in_progress'].includes(task.status)) return 'In progress'
  if (task.status === 'ready_for_review') return 'Ready for review'
  if (task.status === 'ready_for_qa') return 'Ready for QA'
  if (task.status === 'changes_required' || task.status === 'qa_failed') return 'Changes required'
  if (task.status === 'ready') {
    const metadata = task.metadata
    const dispatch = record((task as TaskNode & { releaseDispatch?: unknown }).releaseDispatch)
    return task.isReady && metadata?.executionReady !== false && dispatch.eligible !== false
      ? 'Ready for development' : 'Holds / planning'
  }
  if (task.status === 'draft' || task.status === 'blocked') return 'Holds / planning'
}

function nextStep(task: TaskNode): string {
  switch (task.status) {
    case 'in_progress': return 'Finish implementation and submit for review'
    case 'review_in_progress': return 'Complete the independent review'
    case 'qa_in_progress': return 'Complete QA and record the result'
    case 'ready_for_review': return text(task.metadata?.assignedAgentId) ? 'Begin the independent review' : 'Assign an independent reviewer'
    case 'ready_for_qa': return text(task.metadata?.assignedAgentId) ? 'Begin candidate validation' : 'Assign QA to validate the candidate'
    case 'changes_required': return 'Address review findings and resubmit'
    case 'qa_failed': return 'Correct the failure, then request review'
    case 'draft': return 'Complete planning before development'
    case 'blocked': return text(task.metadata?.blockedReason) ? 'Resolve the recorded blocker' : 'Lead to identify and resolve the blocker'
    case 'ready': {
      if (task.metadata?.executionReady === false) return task.metadata?.planStatus === 'draft' ? 'Approve the execution plan' : 'Lead to resolve the execution hold'
      if (task.blockedBy.length) return 'Wait for required dependencies'
      const dispatch = record((task as TaskNode & { releaseDispatch?: unknown }).releaseDispatch)
      if (dispatch.eligible === false) return 'Lead to release the execution hold'
      if (!task.isReady) return 'Lead to check execution eligibility'
      return 'Claim and begin development'
    }
    default: return ''
  }
}

export function projectReleaseReport(tasks: readonly TaskNode[], options: {
  taskIds?: ReadonlySet<string> | null
  workspaceIds?: ReadonlySet<string>
  namespace: string
  agents?: readonly { id: string; displayName: string }[]
  workspaces?: readonly WorkspaceRecord[]
  operationalScopes?: readonly OperationalScopeData[]
  nowMs?: number
}) {
  const uniqueTasks = [...new Map(tasks.map(task => [task.id, task])).values()]
  const listIds = options.workspaceIds ? new Set([...options.workspaceIds].map(id => `${options.namespace}::workspace-${id}`)) : undefined
  const inScope = (task: TaskNode) => (!options.taskIds || options.taskIds.has(task.id)) &&
    (!listIds || listIds.has(task.listId))
  // Discover containers over the full graph before restricting membership.
  const leaves = executableLeaves(uniqueTasks).filter(inScope)
  const scopedTasks = uniqueTasks.filter(inScope)
  const leafIds = new Set(leaves.map(task => task.id))
  const names = new Map(options.agents?.map(agent => [agent.id, agent.displayName]))
  const currentHolds = operationalHolds((options.operationalScopes || []).filter(scope => !options.workspaceIds || options.workspaceIds.has(scope.bootstrap.workspace.id)), options.taskIds, options.nowMs)
  const lanes = REPORT_LANES.map(label => ({ label, rows: [] as ReportRow[] }))
  for (const task of leaves) {
    const label = laneFor(task)
    if (!label) continue
    const assigned = text(task.metadata?.assignedAgentId)
    const agent = assigned ? names.get(assigned) || text(task.metadata?.assignedDisplayName) || 'Assigned agent (name unavailable)' : 'Unassigned'
    lanes.find(lane => lane.label === label)!.rows.push({ task, agent, next: currentHolds.agents.find(hold => hold.taskId === task.id || (hold.agentId && hold.agentId === assigned))?.next || nextStep(task) })
  }
  for (const lane of lanes) lane.rows.sort((a, b) => a.task.priority - b.task.priority || a.task.title.localeCompare(b.task.title) || a.task.id.localeCompare(b.task.id))
  const delivered = leaves.filter(hasRecordedDeliveryProof)
  return {
    lanes,
    total: leaves.length,
    containers: scopedTasks.filter(task => !leafIds.has(task.id) && task.status !== 'cancelled').length,
    done: leaves.filter(task => task.status === 'done').length,
    tested: leaves.filter(task => task.status === 'tested').length,
    completeDeliveryReceipts: delivered.length,
    deliveryEvidence: releaseDeliveryEvidence(leaves),
    deploymentReceipts: delivered.filter(task => {
      const receipt = record(task.metadata?.deliveryReceipt), deploy = record(receipt.deploy), integration = record(receipt.integration)
      return deploy.state === 'verified' && text(deploy.target) && text(deploy.commit) && text(deploy.commit)?.toLowerCase() === text(integration.targetCommit)?.toLowerCase()
    }).length,
    operationalHolds: currentHolds.operational,
    agentHolds: currentHolds.agents,
    holds: (options.workspaces || []).filter(workspace => !options.workspaceIds || options.workspaceIds.has(workspace.id))
      .filter(workspace => workspace.status === 'paused' || workspace.status === 'draining')
      .map(workspace => ({ id: workspace.id, title: workspace.title, status: workspace.status, next: workspace.status === 'paused' ? 'Operator to resume the workspace when ready' : 'Lead to finish active work before new dispatch' }))
  }
}
