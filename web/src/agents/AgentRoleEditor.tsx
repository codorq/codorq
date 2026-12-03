import React, { useState, useEffect, useMemo } from 'react'
import { useToast } from '../useToast.js'

export const STANDARD_AGENT_ROLES = [
  'lead',
  'reviewer',
  'qa',
  'dev',
  'backend_dev',
  'frontend_dev',
  'maintenance_dev',
  'docs_dev'
] as const

export interface PrReviewAuthorizationView {
  workspaceId?: string
  aspects?: string[]
  source?: string
}

export interface AgentRoleEditorProps {
  agentId: string
  roles: string[]
  isLead: boolean
  workspaceId: string
  leadState?: string
  agentStatus?: string
  displayName?: string
  prReviewAuthorization?: PrReviewAuthorizationView | null
  onRolesUpdated?: (newRoles: string[]) => void
  onLeadTransferred?: () => void
  onPrReviewAuthorizationUpdated?: (auth: PrReviewAuthorizationView | null) => void
  disabled?: boolean
  compact?: boolean
}

export function canTransferWorkspaceLead(isLead: boolean, agentStatus?: string): boolean {
  return !isLead && agentStatus === 'active'
}

export function AgentRoleEditor({
  agentId,
  roles,
  isLead,
  workspaceId,
  leadState,
  agentStatus,
  displayName,
  prReviewAuthorization,
  onRolesUpdated,
  onLeadTransferred,
  onPrReviewAuthorizationUpdated,
  disabled = false,
  compact = false
}: AgentRoleEditorProps) {
  const { addToast } = useToast()
  const [selectedRoles, setSelectedRoles] = useState<string[]>(roles || [])
  const [isSaving, setIsSaving] = useState(false)
  const [isLeadPending, setIsLeadPending] = useState(false)
  const [aspectsInput, setAspectsInput] = useState<string>((prReviewAuthorization?.aspects ?? []).join(', '))
  const [isSavingAspects, setIsSavingAspects] = useState(false)
  const [operatorAuthenticated, setOperatorAuthenticated] = useState<boolean | null>(null)
  const [operatorConfigured, setOperatorConfigured] = useState<boolean | null>(null)
  const [operatorTokenInput, setOperatorTokenInput] = useState<string>('')
  const [isUnlockingOperator, setIsUnlockingOperator] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [isEditingCompact, setIsEditingCompact] = useState(false)

  useEffect(() => {
    setSelectedRoles(roles || [])
    setErrorMessage(null)
  }, [roles])

  useEffect(() => {
    setAspectsInput((prReviewAuthorization?.aspects ?? []).join(', '))
  }, [prReviewAuthorization])

  useEffect(() => {
    if (!roles.includes('reviewer')) return
    let active = true
    fetch('/api/operator/session', { credentials: 'same-origin' })
      .then((res) => res.json().catch(() => null))
      .then((body: { ok?: boolean; configured?: boolean; authenticated?: boolean } | null) => {
        if (active && body?.ok) {
          setOperatorConfigured(body.configured !== false)
          setOperatorAuthenticated(Boolean(body.authenticated))
        }
      })
      .catch(() => {})
    return () => { active = false }
  }, [roles])

  const allRoleOptions = useMemo(() => {
    const set = new Set<string>([...STANDARD_AGENT_ROLES, ...(roles || [])])
    return Array.from(set)
  }, [roles])

  const hasChanges = useMemo(() => {
    const currentSorted = [...(roles || [])].sort()
    const selectedSorted = [...selectedRoles].sort()
    return JSON.stringify(currentSorted) !== JSON.stringify(selectedSorted)
  }, [roles, selectedRoles])

  const toggleRole = (role: string) => {
    setSelectedRoles((current) =>
      current.includes(role)
        ? current.filter((r) => r !== role)
        : [...current, role]
    )
    setErrorMessage(null)
  }

  const handleSave = async () => {
    if (isSaving || disabled) return
    if (selectedRoles.length === 0) {
      const err = 'Agent must have at least one role.'
      setErrorMessage(err)
      addToast(err, 'error')
      return
    }

    setIsSaving(true)
    setErrorMessage(null)

    try {
      const res = await fetch('/api/workspaces/agents/update', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ agentId, roles: selectedRoles })
      })

      const body = await res.json().catch(() => null) as {
        ok?: boolean
        error?: string
        agent?: { roles?: string[] }
      } | null

      if (!res.ok || !body?.ok) {
        const err = body?.error || `HTTP ${res.status}`
        throw new Error(err)
      }

      if (!body?.agent || !Array.isArray(body.agent.roles)) {
        throw new Error('Server returned invalid or missing agent roles in response.')
      }

      const returnedRoles = body.agent.roles
      setSelectedRoles(returnedRoles)
      onRolesUpdated?.(returnedRoles)
      addToast(`Roles updated: ${returnedRoles.join(', ')}`, 'success')
      if (compact) {
        setIsEditingCompact(false)
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setErrorMessage(msg)
      addToast(`Role update failed: ${msg}`, 'error')
    } finally {
      setIsSaving(false)
    }
  }

  const handleCancel = () => {
    setSelectedRoles(roles || [])
    setErrorMessage(null)
    if (compact) {
      setIsEditingCompact(false)
    }
  }

  const handleMakeLead = async () => {
    if (isLeadPending || disabled || !workspaceId) return
    setIsLeadPending(true)
    try {
      const res = await fetch('/api/workspaces/lead', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          workspaceId,
          agentId,
          operatorOverride: true
        })
      })

      const body = await res.json().catch(() => null) as { ok?: boolean; error?: string } | null
      if (!res.ok || !body?.ok) {
        const err = body?.error || `HTTP ${res.status}`
        throw new Error(err)
      }

      addToast(`${displayName || agentId} set as workspace lead`, 'success')
      onLeadTransferred?.()
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      addToast(`Make lead failed: ${msg}`, 'error')
    } finally {
      setIsLeadPending(false)
    }
  }

  const handleUnlockOperatorSession = async () => {
    if (isUnlockingOperator || !operatorTokenInput.trim()) return
    setIsUnlockingOperator(true)
    setErrorMessage(null)
    try {
      const res = await fetch('/api/operator/session', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: operatorTokenInput.trim() })
      })
      const body = await res.json().catch(() => null) as { ok?: boolean; authenticated?: boolean; error?: string } | null
      if (!res.ok || !body?.ok || !body.authenticated) {
        throw new Error(body?.error || `HTTP ${res.status}`)
      }
      setOperatorAuthenticated(true)
      setOperatorTokenInput('')
      addToast('Operator session verified', 'success')
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setErrorMessage(msg)
      addToast(`Operator unlock failed: ${msg}`, 'error')
    } finally {
      setIsUnlockingOperator(false)
    }
  }

  const handleSavePrReviewAspects = async (aspects: string[] | null) => {
    if (isSavingAspects || disabled || !operatorAuthenticated) return
    setIsSavingAspects(true)
    setErrorMessage(null)
    try {
      const res = await fetch('/api/operator/agents/pr-review-authorization', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'content-type': 'application/json'
        },
        body: JSON.stringify({ agentId, aspects })
      })
      const body = await res.json().catch(() => null) as {
        ok?: boolean
        error?: string
        effectiveAuthorization?: PrReviewAuthorizationView | null
        agent?: { metadata?: { prReviewAuthorization?: PrReviewAuthorizationView | null } }
      } | null
      if (res.status === 403) {
        setOperatorAuthenticated(false)
      }
      if (!res.ok || !body?.ok) {
        throw new Error(body?.error || `HTTP ${res.status}`)
      }
      const nextAuth = body.effectiveAuthorization !== undefined
        ? body.effectiveAuthorization
        : (body.agent?.metadata?.prReviewAuthorization ?? null)
      setAspectsInput((nextAuth?.aspects ?? []).join(', '))
      onPrReviewAuthorizationUpdated?.(nextAuth)
      if (aspects === null && nextAuth?.aspects?.length) {
        const msg = `Agent grant cleared, but ${nextAuth.source || 'policy'} still authorizes: ${nextAuth.aspects.join(', ')}`
        setErrorMessage(msg)
        addToast(msg, 'error')
      } else {
        addToast(
          nextAuth?.aspects?.length
            ? `PR-review aspects authorized (${nextAuth.source || 'operator_web'}): ${nextAuth.aspects.join(', ')}`
            : 'PR-review aspect authorization revoked',
          'success'
        )
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setErrorMessage(msg)
      addToast(msg, 'error')
    } finally {
      setIsSavingAspects(false)
    }
  }

  if (compact && !isEditingCompact) {
    return (
      <div className="compact-roles-display" style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
        {roles.length > 0 ? (
          roles.map((r) => (
            <span key={r} className="agent-role-badge">
              {r}
            </span>
          ))
        ) : (
          <span className="muted">—</span>
        )}
        <button
          type="button"
          className="secondary compact btn-edit-roles"
          style={{ marginLeft: 4, padding: '1px 6px', fontSize: '0.75rem' }}
          onClick={() => setIsEditingCompact(true)}
          disabled={disabled}
          title="Edit agent roles"
        >
          Edit
        </button>
      </div>
    )
  }

  return (
    <div className="agent-role-editor roles-editor-container">
      <fieldset className="roles-fieldset">
        <legend className="roles-legend visually-hidden">Agent Roles</legend>
        <div className="roles-checkbox-grid">
          {allRoleOptions.map((role) => {
            const isChecked = selectedRoles.includes(role)
            return (
              <label key={role} className="role-checkbox-item">
                <input
                  type="checkbox"
                  role="checkbox"
                  aria-label={`Role ${role}`}
                  checked={isChecked}
                  onChange={() => toggleRole(role)}
                  disabled={isSaving || disabled}
                />
                <span className="role-name">{role}</span>
                {role === 'lead' && isLead && (
                  <span className="chip lead-chip" title="Active workspace lead pointer">
                    active lead
                  </span>
                )}
              </label>
            )
          })}
        </div>
      </fieldset>

      {errorMessage && (
        <p className="danger-text roles-error" role="alert" style={{ margin: '4px 0', fontSize: '0.8rem' }}>
          {errorMessage}
        </p>
      )}

      <p className="muted roles-help-text" style={{ fontSize: '0.78rem', margin: '4px 0 8px 0', lineHeight: 1.35 }}>
        Granting the <code>lead</code> role authorizes this agent for lead tasks; transferring the workspace lead pointer is an explicit action.
      </p>

      <div className="button-row compact-actions" style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <button
          type="button"
          className="primary compact btn-save-roles"
          onClick={() => void handleSave()}
          disabled={isSaving || disabled || !hasChanges}
          title={!hasChanges ? 'No role changes to save' : 'Save updated roles'}
        >
          {isSaving ? 'Saving roles…' : 'Save Roles'}
        </button>
        {(hasChanges || (compact && isEditingCompact)) && (
          <button
            type="button"
            className="secondary compact btn-cancel-roles"
            onClick={handleCancel}
            disabled={isSaving || disabled}
          >
            Cancel
          </button>
        )}
      </div>

      {roles.includes('reviewer') && (
        <div className="roles-pr-review-aspects-bar" style={{ marginTop: 8, paddingTop: 6, borderTop: '1px solid var(--line-subtle)' }}>
          <div style={{ fontSize: '0.75rem', opacity: 0.85, marginBottom: 4 }}>
            Effective source: <strong>{prReviewAuthorization?.aspects?.length ? (prReviewAuthorization.source || 'agent_metadata') : 'none'}</strong>
          </div>
          {operatorConfigured === false && (
            <p role="status">Operator control is unconfigured. Set the token hash on the Cockpit server to manage PR-review authorization.</p>
          )}
          {operatorConfigured === true && operatorAuthenticated === false && (
            <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginBottom: 6, flexWrap: 'wrap' }}>
              <input
                type="password"
                aria-label="Operator Control Token"
                value={operatorTokenInput}
                onChange={(e) => setOperatorTokenInput(e.target.value)}
                placeholder="Operator control token"
                disabled={isUnlockingOperator || disabled}
                style={{ flex: '1 1 180px' }}
              />
              <button
                type="button"
                className="secondary compact btn-unlock-operator"
                onClick={() => void handleUnlockOperatorSession()}
                disabled={isUnlockingOperator || !operatorTokenInput.trim() || disabled}
              >
                {isUnlockingOperator ? 'Verifying…' : 'Unlock Operator'}
              </button>
            </div>
          )}
          <label style={{ display: 'block', fontSize: '0.78rem', marginBottom: 4 }}>
            PR-Review Aspects (exceptional-use authorization):
            <input
              type="text"
              aria-label="PR-Review Aspects"
              value={aspectsInput}
              onChange={(e) => setAspectsInput(e.target.value)}
              placeholder="e.g. correctness, integration, security"
              disabled={isSavingAspects || disabled || !operatorAuthenticated}
              style={{ width: '100%', marginTop: 4 }}
            />
          </label>
          <div className="button-row compact-actions" style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <button
              type="button"
              className="secondary compact btn-save-pr-aspects"
              onClick={() => void handleSavePrReviewAspects(aspectsInput.split(',').map((s) => s.trim()).filter(Boolean))}
              disabled={isSavingAspects || disabled || !operatorAuthenticated}
            >
              {isSavingAspects ? 'Saving…' : 'Save PR Aspects'}
            </button>
            {(prReviewAuthorization?.aspects?.length ?? 0) > 0 && (
              <button
                type="button"
                className="secondary compact btn-revoke-pr-aspects"
                onClick={() => void handleSavePrReviewAspects(null)}
                disabled={isSavingAspects || disabled || !operatorAuthenticated}
              >
                Revoke PR Aspects
              </button>
            )}
          </div>
        </div>
      )}

      {canTransferWorkspaceLead(isLead, agentStatus) && (
        <div className="roles-lead-transfer-bar" style={{ marginTop: 8, paddingTop: 6, borderTop: '1px solid var(--line-subtle)' }}>
          <button
            type="button"
            className="secondary compact btn-make-lead"
            onClick={() => void handleMakeLead()}
            disabled={isLeadPending || isSaving || disabled}
            title="Explicitly transfer the workspace lead pointer to this agent"
          >
            {isLeadPending ? 'Assigning lead…' : '★ Assign as workspace lead'}
          </button>
        </div>
      )}
    </div>
  )
}
