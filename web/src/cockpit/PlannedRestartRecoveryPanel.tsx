import { useMemo, useState } from 'react'
import { useResource } from '../lib/useResource'
import { fetchJson } from '../utils'

type Decision = 'retry' | 'replace' | 'skip' | 'abort'

type RecoveryAction = {
  kind: string
  slotId: string
  isLead: boolean
  reason?: string
  detail?: string
  decision?: Decision
}

type RecoveryResponse = {
  ok: boolean
  manifest: { recoveryDecisions?: Record<string, { decision: Decision }> } | null
  plan: {
    actions: RecoveryAction[]
    dispatchGate: {
      canResume: boolean
      pendingSlotIds: string[]
      acceptedNonDispatchableSlotIds: string[]
    }
  } | null
}

type Props = {
  namespace: string
  workspaceId: string
}

const decisions: Decision[] = ['retry', 'replace', 'skip', 'abort']

export function PlannedRestartRecoveryPanel({ namespace, workspaceId }: Props) {
  const key = `planned-restart-recovery:${namespace}:${workspaceId}`
  const recovery = useResource<RecoveryResponse>(
    key,
    () => fetchJson<RecoveryResponse>(`/api/workspaces/restart/recovery?namespace=${encodeURIComponent(namespace)}&workspaceId=${encodeURIComponent(workspaceId)}`),
    { refreshIntervalMs: 10_000 }
  )
  const [saving, setSaving] = useState<string | null>(null)
  const [applying, setApplying] = useState(false)
  const plan = recovery.data?.plan
  const gatedActions = useMemo(
    () => plan?.actions.filter((action) => action.kind === 'operator_gate' || action.kind === 'operator_decision') || [],
    [plan]
  )

  if (recovery.isLoading && !recovery.data) return <div className="muted">Loading restart recovery…</div>
  if (recovery.error) return <div className="muted">Restart recovery unavailable: {recovery.error.message}</div>
  if (!recovery.data?.manifest || !plan) return null

  const decide = async (slotId: string, decision: Decision) => {
    setSaving(`${slotId}:${decision}`)
    try {
      await fetchJson('/api/workspaces/restart/recovery/decision', {
        method: 'POST',
        body: { namespace, workspaceId, slotId, decision }
      })
      recovery.refresh()
    } finally {
      setSaving(null)
    }
  }

  const apply = async () => {
    setApplying(true)
    try {
      await fetchJson('/api/workspaces/restart/recovery/apply', {
        method: 'POST',
        body: { namespace, workspaceId }
      })
      recovery.refresh()
    } finally {
      setApplying(false)
    }
  }

  return (
    <section className="cockpit-restart-recovery" aria-label="Planned restart recovery">
      <div className="cockpit-restart-recovery-header">
        <strong>Planned restart recovery</strong>
        <span>
          <span className={plan.dispatchGate.canResume ? 'status-good' : 'muted'}>
            {plan.dispatchGate.canResume ? 'Dispatch may resume' : `Waiting for ${plan.dispatchGate.pendingSlotIds.length} slot${plan.dispatchGate.pendingSlotIds.length === 1 ? '' : 's'}`}
          </span>
          <button className="secondary" disabled={applying || saving !== null} onClick={() => void apply()}>
            {applying ? 'Applying…' : 'Apply recovery'}
          </button>
        </span>
      </div>
      {gatedActions.length === 0 ? (
        <span className="muted">No operator decisions required.</span>
      ) : gatedActions.map((action) => (
        <div className="cockpit-restart-recovery-row" key={action.slotId}>
          <span>
            <strong>{action.slotId}</strong>{action.isLead ? ' · lead' : ''}
            {action.detail ? <small className="muted"> · {action.detail}</small> : null}
          </span>
          <span className="cockpit-restart-recovery-actions">
            {decisions.map((decision) => (
              <button
                key={decision}
                className={decision === 'abort' ? 'secondary danger' : 'secondary'}
                disabled={saving !== null}
                onClick={() => void decide(action.slotId, decision)}
              >
                {saving === `${action.slotId}:${decision}` ? 'Saving…' : decision}
              </button>
            ))}
          </span>
        </div>
      ))}
      {plan.dispatchGate.acceptedNonDispatchableSlotIds.length > 0 && (
        <small className="muted">
          Accepted non-dispatchable: {plan.dispatchGate.acceptedNonDispatchableSlotIds.join(', ')}
        </small>
      )}
    </section>
  )
}
