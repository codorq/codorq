import type { TaskGraphResponse, WorkspaceBootstrap } from '../types.js'
import { fetchJson } from '../utils.js'
import type { FamilyAvailabilityView } from '../admin/family-availability-types.js'
import type { AttentionResponse } from './types.js'
export type OperationalScopeData = {
  namespace: string
  bootstrap: WorkspaceBootstrap
  graph: { graph: TaskGraphResponse['graph'] }
  families: FamilyAvailabilityView
  attention?: AttentionResponse | null
  attentionError?: string | null
}
export type WorkspaceGraphScopeData = {
  namespace: string
  bootstrap: WorkspaceBootstrap
  graph: TaskGraphResponse
  requestedAt?: string
}
export type ScopeData = OperationalScopeData & {
  graph: TaskGraphResponse
}
export function scopeDataKey(namespace: string, workspaceId: string) { return `cockpit-scope:${namespace}:${workspaceId}` }
export function workspaceGraphDataKey(namespace: string, workspaceId: string) { return `cockpit-report-graph:${namespace}:${workspaceId}` }
export function familyAvailabilityKey(namespace: string, workspaceId: string) { return `cockpit-families:${namespace}:${workspaceId}` }
// Names the dependency that failed, so a scope error says which request to retry (task 143f9a3e).
// The error name is kept: the resource cache does not retry a RuntimeTimeoutError.
function labelled<T>(label: string, request: Promise<T>): Promise<T> {
  return request.catch((error: unknown) => {
    const wrapped = new Error(`${label}: ${error instanceof Error ? error.message : String(error)}`)
    if (error instanceof Error) wrapped.name = error.name
    throw wrapped
  })
}

export async function fetchWorkspaceGraphScope(namespace: string, workspaceId: string): Promise<WorkspaceGraphScopeData> {
  const requestedAt = new Date().toISOString()
  try {
    const [bootstrap, graph] = await Promise.all([
      labelled('Workspace', fetchJson<{ bootstrap: WorkspaceBootstrap }>(`/api/workspaces/bootstrap?workspaceId=${encodeURIComponent(workspaceId)}&namespace=${encodeURIComponent(namespace)}`)),
      labelled('Task graph', fetchJson<TaskGraphResponse>(`/api/tasks/graph?namespace=${encodeURIComponent(namespace)}&listId=${encodeURIComponent(`${namespace}::workspace-${workspaceId}`)}&includeMetrics=true`))
    ])
    if (!bootstrap.bootstrap?.workspace || !Array.isArray(bootstrap.bootstrap.agents) || !Array.isArray(graph.graph?.tasks)) {
      throw new Error('Workspace task data is unavailable.')
    }
    return {
      namespace,
      bootstrap: bootstrap.bootstrap,
      graph,
      requestedAt
    }
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error))
    ;(err as Error & { requestedAt?: string }).requestedAt = requestedAt
    throw err
  }
}

export async function fetchFamilyAvailability(namespace: string, workspaceId: string): Promise<FamilyAvailabilityView> {
  const families = await labelled(
    'Agent families',
    fetchJson<FamilyAvailabilityView>(`/api/admin/agent-family-availability?workspaceId=${encodeURIComponent(workspaceId)}&namespace=${encodeURIComponent(namespace)}`)
  )
  if (families.workspaceId !== workspaceId || !Array.isArray(families.families)) {
    throw new Error('Current operational hold data is unavailable.')
  }
  return families
}

export async function fetchScopeData(namespace: string, workspaceId: string): Promise<ScopeData> {
  const [graphScope, families, attentionOutcome] = await Promise.all([
    fetchWorkspaceGraphScope(namespace, workspaceId),
    fetchFamilyAvailability(namespace, workspaceId),
    labelled('Attention', fetchJson<AttentionResponse>(`/api/attention?namespace=${encodeURIComponent(namespace)}&workspaceId=${encodeURIComponent(workspaceId)}`))
      .then(
        (data) => ({ data, error: null as string | null }),
        (error: unknown) => ({ data: null, error: error instanceof Error ? error.message : String(error) })
      )
  ])
  const validAttention = attentionOutcome.data && Array.isArray(attentionOutcome.data.signals) ? attentionOutcome.data : null
  const attentionError = attentionOutcome.error || (attentionOutcome.data && !Array.isArray(attentionOutcome.data.signals) ? 'Attention signals format invalid.' : null)
  return {
    ...graphScope,
    families,
    attention: validAttention,
    attentionError
  }
}
