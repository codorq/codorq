import type { AttentionSignal } from '../cockpit/types.js'
import { classifyAttentionCategory, explicitOperatorAction, needsOperatorClarification } from '../cockpit/operator-inbox.js'

export type WorkspaceAction = {
  id: string
  action: string
  target: string
  requiredActor: 'Operator' | 'Lead / runtime'
  reason: string
  signal: AttentionSignal
}

export function formatGateAge(ageMs: number): string {
  const minutes = Math.floor(ageMs / 60_000)
  if (minutes < 1) return 'under a minute'
  if (minutes < 60) return `${minutes} min`
  const hours = Math.floor(minutes / 60)
  if (hours < 48) return `${hours} h`
  return `${Math.floor(hours / 24)} d`
}

export function projectWorkspaceOperatorActions(signals: AttentionSignal[], workspaceId: string) {
  const needsYou: WorkspaceAction[] = []
  const needsClarification: WorkspaceAction[] = []
  const teamQueue: WorkspaceAction[] = []

  for (const signal of signals) {
    if (signal.workspaceId !== workspaceId) continue
    const klass = classifyAttentionCategory(signal.category, signal.requiresOperator, signal.leadActionable)
    if (klass === 'operator_required') {
      const action = explicitOperatorAction(signal)
      const item = {
        id: signal.id,
        action: action || 'Clarify the required decision',
        target: signal.subject.label,
        requiredActor: 'Operator' as const,
        reason: signal.reason,
        signal
      }
      if (needsOperatorClarification(signal)) needsClarification.push(item)
      else needsYou.push(item)
    } else if (klass === 'lead_runtime_queue') {
      teamQueue.push({
        id: signal.id,
        action: 'Follow up',
        target: signal.subject.label,
        requiredActor: 'Lead / runtime',
        reason: signal.reason,
        signal
      })
    }
  }

  return { needsYou, needsClarification, teamQueue }
}
