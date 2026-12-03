import { FLOW_STAGES } from '../../../src/core/task-metrics.js'

export const METRICS_VIEWS = [
  { id: 'overview', label: 'Overview' },
  { id: 'delivery', label: 'Delivery' },
  { id: 'flow', label: 'Flow & quality' }
] as const
export type MetricsView = typeof METRICS_VIEWS[number]['id']
export const readMetricsView = (search: string): MetricsView => {
  const value = new URLSearchParams(search).get('metricsView')
  return METRICS_VIEWS.find(view => view.id === value)?.id ?? 'overview'
}
export function metricsViewParams(search: string, view: MetricsView): URLSearchParams {
  const params = new URLSearchParams(search)
  params.set('metricsView', view)
  return params
}

/** Keep shell scope/time state, but remove list filters that would change the counted cohort. */
export function metricsTaskParams(search: string, workspaceId: string, release: string, statuses: readonly string[]): URLSearchParams {
  const params = new URLSearchParams(search)
  for (const key of [...params.keys()]) if (key.startsWith('task')) params.delete(key)
  params.delete('view')
  // Navigation merges supplied params onto the destination. Explicit neutral values also clear
  // stale filters on an ordinary in-app click, not only in the anchor's standalone URL.
  for (const key of ['taskPriority', 'taskComplexity', 'taskAgent', 'taskAssignment', 'taskBlocked', 'taskBlocking', 'taskExecution', 'taskTags', 'taskTimeRange']) params.set(key, 'all')
  params.set('taskQuery', '')
  params.set('taskFrom', '')
  params.set('taskTo', '')
  params.set('workspaceId', workspaceId)
  params.set('release', release)
  params.set('taskStatus', statuses.join(','))
  params.set('taskRows', 'leaves')
  params.set('taskExcludeTags', 'all')
  return params
}
export const REMAINING_STATUSES = Object.entries(FLOW_STAGES).filter(([stage]) => stage !== 'done').flatMap(([, statuses]) => [...statuses])
