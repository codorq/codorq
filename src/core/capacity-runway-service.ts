import type { AgentInstanceRecord } from './agents-service.js'
import { evaluateCapacityRunway, summarizeCapacityRunway, type CapacityRunwayReport } from './capacity-runway.js'
import { resolveWorkspaceHold } from './operator-holds.js'
import type { MemoryServiceOptions } from './service-options.js'
import type { TaskGraph } from './task-record-types.js'
import { occupiedAgentIdsFromGraph } from './task-visibility.js'
import type { WorkspaceRecord } from './workspaces.js'

export type { CapacityRunwayReport } from './capacity-runway.js'

// The report is per workspace, so queue-empty evidence from several idle agents inside one
// window is one evaluation, not one graph build per agent.
export const CAPACITY_RUNWAY_QUEUE_EMPTY_FLOOR_MS = 45_000

export interface CapacityRunwayState {
  reports: Map<string, CapacityRunwayReport>
  wakeFingerprints: Map<string, string>
  queueEmptyAt: Map<string, number>
  evaluatedAt: Map<string, number>
}

export function createCapacityRunwayState(): CapacityRunwayState {
  return {
    reports: new Map<string, CapacityRunwayReport>(),
    wakeFingerprints: new Map<string, string>(),
    queueEmptyAt: new Map<string, number>(),
    evaluatedAt: new Map<string, number>()
  }
}

export interface CapacityRunwayEvaluateInput {
  trigger: 'idle_tick' | 'queue_empty' | 'manual'
  agentId?: string
  graph?: TaskGraph
  dispatchableAgents?: AgentInstanceRecord[]
  occupiedAgentIds?: Set<string>
}

export interface CapacityRunwayServiceDeps {
  options: Pick<MemoryServiceOptions, 'namespace' | 'schedulerDisabled' | 'wakeRunwayMinReadyPerLane' | 'runtimeLogger'>
  state: CapacityRunwayState
  getWorkspaceByIdAsync(workspaceId: string): Promise<WorkspaceRecord | null>
  getTaskGraphAsync(listId: string): Promise<TaskGraph>
  getDispatchableAgentsAsync(workspaceId: string): Promise<{ dispatchable: AgentInstanceRecord[] }>
  ensureControlTopicAsync(topic: string, workspaceId: string): Promise<void>
  addMessageAsync(input: unknown): Promise<unknown>
  maybeWakeLeadForEventAsync(workspaceId: string, eventDetails: string): void
  evaluateCapacityRunwayAsync(workspaceId: string, input: CapacityRunwayEvaluateInput): Promise<CapacityRunwayReport | null>
}

export function getCapacityRunwayReport(
  state: CapacityRunwayState,
  workspaceId: string
): CapacityRunwayReport | undefined {
  return state.reports.get(workspaceId)
}

// A live terminal-backed agent that just read an empty queue is durable evidence that capacity
// and work have diverged right now, not at the next idle tick. Debounced per agent so a check-in
// loop cannot turn one idle worker into a wake storm, and floored per workspace so an idle fleet
// of N agents costs one task-graph build per window rather than N (finding b2d7d531).
export function noteAgentQueueEmpty(
  deps: CapacityRunwayServiceDeps,
  workspaceId: string,
  agentId: string
): void {
  if (deps.options.schedulerDisabled) return
  const key = `${workspaceId}::${agentId}`
  const now = Date.now()
  const last = deps.state.queueEmptyAt.get(key) ?? 0
  if (now - last < 60_000) return
  deps.state.queueEmptyAt.set(key, now)
  const workspaceLast = deps.state.evaluatedAt.get(workspaceId) ?? 0
  if (now - workspaceLast < CAPACITY_RUNWAY_QUEUE_EMPTY_FLOOR_MS) return
  // Claimed synchronously: the evaluation below is asynchronous, and every other queue-empty
  // report arriving before its first await must already see the window as taken.
  deps.state.evaluatedAt.set(workspaceId, now)
  void deps.evaluateCapacityRunwayAsync(workspaceId, { trigger: 'queue_empty', agentId }).catch((error) => {
    deps.options.runtimeLogger?.warn('memory-service', 'capacity-runway-queue-empty-failed', {
      workspaceId,
      agentId,
      error: error instanceof Error ? error.message : String(error)
    })
  })
}

/**
 * Evaluate the ready runway and, when the picture changed and asks for lead attention, post one
 * durable delta to the lead channel and request a lead wake. The runtime proposes: the report
 * names the gap and the recommended action, and never promotes, re-roles or launches anything.
 */
export async function evaluateCapacityRunwayAsync(
  deps: CapacityRunwayServiceDeps,
  workspaceId: string,
  input: CapacityRunwayEvaluateInput
): Promise<CapacityRunwayReport | null> {
  const workspace = await deps.getWorkspaceByIdAsync(workspaceId)
  if (!workspace || resolveWorkspaceHold(workspace)) return null
  deps.state.evaluatedAt.set(workspaceId, Date.now())
  const listId = `${deps.options.namespace}::workspace-${workspaceId}`
  const graph = input.graph ?? await deps.getTaskGraphAsync(listId)
  const dispatchableAgents = input.dispatchableAgents ?? (await deps.getDispatchableAgentsAsync(workspaceId)).dispatchable
  const occupiedAgentIds = input.occupiedAgentIds ?? occupiedAgentIdsFromGraph(graph)
  const previous = deps.state.reports.get(workspaceId)
  const report = evaluateCapacityRunway({
    graph,
    dispatchableAgents,
    occupiedAgentIds,
    leadAgentId: workspace.leadAgentId ?? undefined,
    minReadyPerLane: Math.max(0, deps.options.wakeRunwayMinReadyPerLane ?? 1),
    previousIdleAgentIds: previous ? new Set(previous.lanes.flatMap((lane) => lane.idleAgentIds)) : undefined,
    previousDispatchableAgentIds: previous ? new Set(previous.lanes.flatMap((lane) => [...lane.idleAgentIds, ...lane.busyAgentIds])) : undefined
  })
  deps.state.reports.set(workspaceId, report)

  if (!report.attention) {
    // A healthy runway clears the memory so the next shortfall is a new event, not a repeat.
    deps.state.wakeFingerprints.delete(workspaceId)
    return report
  }
  const fingerprint = `${report.fingerprint}|${report.newlyIdleAgentIds.join(',')}|${report.newlyUnavailableAgentIds.join(',')}`
  if (deps.state.wakeFingerprints.get(workspaceId) === fingerprint) return report
  deps.state.wakeFingerprints.set(workspaceId, fingerprint)
  if (!workspace.leadAgentId) return report

  const summary = summarizeCapacityRunway(report)
  const topic = `workspace/${workspaceId}/lead`
  await deps.ensureControlTopicAsync(topic, workspaceId)
  await deps.addMessageAsync({
    sessionId: topic,
    role: 'system',
    content: `${summary}. Trigger: ${input.trigger}${input.agentId ? ` (${input.agentId} reported an empty queue)` : ''}. Codorq proposes only; roles, drafts and agents change through the lead or operator.`,
    metadata: {
      type: 'instruction',
      kind: 'capacity_runway',
      trigger: input.trigger,
      ...(input.agentId ? { agentId: input.agentId } : {}),
      scope: report.scope,
      lanes: report.lanes.map((lane) => ({
        lane: lane.lane,
        role: lane.role,
        readyCount: lane.readyCount,
        idleAgentIds: lane.idleAgentIds,
        busyAgentIds: lane.busyAgentIds,
        runwayThreshold: lane.runwayThreshold,
        belowRunway: lane.belowRunway,
        uncoveredRole: lane.uncoveredRole,
        noCandidateTaskIds: lane.noCandidateTasks.map((task) => task.id)
      })),
      newlyIdleAgentIds: report.newlyIdleAgentIds,
      newlyUnavailableAgentIds: report.newlyUnavailableAgentIds,
      nearReadyTaskIds: report.nearReadyTasks.map((task) => task.id),
      promotableDraftIds: report.promotableDrafts.map((task) => task.id),
      draftExceptionIds: report.draftExceptions.map((task) => task.id),
      recommendations: report.recommendations,
      audience: [{ type: 'role', role: 'lead' }]
    }
  })
  deps.maybeWakeLeadForEventAsync(workspaceId, summary)
  return report
}
