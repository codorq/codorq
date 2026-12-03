import type { AttentionResponse } from './types'

export function attentionInWorkspaceSet(data: AttentionResponse | undefined, workspaceIds?: ReadonlySet<string>): AttentionResponse | undefined {
  if (!data || !workspaceIds) return data
  const signals = data.signals.filter(signal => signal.workspaceId && workspaceIds.has(signal.workspaceId))
  const bySeverity = { critical: 0, high: 0, medium: 0, low: 0 }
  const byCategory = Object.fromEntries(Object.keys(data.counts?.byCategory ?? {}).map(key => [key, 0])) as AttentionResponse['counts']['byCategory']
  for (const signal of signals) {
    bySeverity[signal.severity]++
    byCategory[signal.category] = (byCategory[signal.category] || 0) + 1
  }
  return { ...data, signals, counts: { bySeverity, byCategory,
    operatorActionRequired: signals.filter(signal => signal.requiresOperator).length,
    leadRuntimeQueue: signals.filter(signal => signal.leadActionable).length } }
}
