import React, { useMemo, useState } from 'react'
import { useResource } from '../../lib/useResource'
import { fetchJson, formatTs } from '../../utils'
import { useToast } from '../../useToast'
import { AgentRoleEditor } from '../../agents/AgentRoleEditor'

type AgentEntry = {
  id: string
  workspaceId: string
  workspaceTitle: string
  family: string
  displayName: string
  roles: string[]
  isLead: boolean
  status?: string
  registeredAt: string
  model: string | null
  metadata?: Record<string, unknown>
  effectivePrReviewAuthorization?: {
    workspaceId: string
    aspects: string[]
    source: 'operator_web' | 'workspace_policy'
  } | null
  familyPolicy?: {
    effective: boolean
    effectiveMode: 'enabled' | 'disabled'
    configuredGlobal?: boolean
    configuredWorkspace?: 'inherit' | 'enabled' | 'disabled'
    source: 'global' | 'workspace' | 'default'
    reason?: string
    updatedAt?: string
    updatedBy?: string
  }
}

type AgentsResponse = { agents: AgentEntry[] }
type AgentBindingResponse = {
  ok: boolean
  binding: null | {
    agentId: string
    sessionId?: string
    tmuxSessionName?: string
    tmuxWindowIndex?: number
    tmuxPaneIndex?: number
    weztermWindowId?: string
    paneTitle?: string
    lastHeartbeatAt?: string
    status: 'live' | 'stale' | 'transport_dead'
    updatedAt: string
  }
}

type Props = {
  agentId: string
  workspaceId?: string
  /** Opens this agent's conversation on the Agents tab. The inspector already names the workspace
   *  once, so the affordance carries no second workspace label of its own. */
  onOpenConversation?: (agentId: string) => void
}

function terminalTargetLabel(binding: AgentBindingResponse['binding']): string {
  if (!binding) return 'No terminal binding'
  const tmux = binding.tmuxSessionName && typeof binding.tmuxPaneIndex === 'number'
    ? `${binding.tmuxSessionName}:${binding.tmuxWindowIndex ?? 0}.${binding.tmuxPaneIndex}`
    : null
  return [
    binding.status,
    binding.paneTitle || null,
    tmux,
    binding.sessionId ? `session ${binding.sessionId.slice(0, 8)}` : null
  ].filter(Boolean).join(' · ')
}

const NO_TERMINAL_CONTROL_REASON = 'MCP work is available; terminal focus, relaunch, title repair, and prompt wake require tmux or a supported host binding.'

export function AgentInspectorPanel({ agentId, workspaceId: selectedWorkspaceId, onOpenConversation }: Props) {
  const { addToast } = useToast()
  const [busyAction, setBusyAction] = useState<'focus' | 'relaunch' | 'pause' | null>(null)
  const [isPaused, setIsPaused] = useState(false)
  const { data, status, error, refresh } = useResource<AgentsResponse>(
    `cockpit-agents:list`,
    () => fetchJson<AgentsResponse>('/api/workspaces/agents'),
    { isEmpty: (response) => response.agents.length === 0 }
  )

  const agent = data?.agents?.find((a) => a.id === agentId)
  const workspaceId = selectedWorkspaceId || agent?.workspaceId
  const binding = useResource<AgentBindingResponse>(
    `cockpit-agent-binding:${workspaceId ?? '-'}:${agentId}`,
    () => workspaceId
      ? fetchJson<AgentBindingResponse>(`/api/agents/${encodeURIComponent(agentId)}/binding?workspaceId=${encodeURIComponent(workspaceId)}`)
      : Promise.resolve({ ok: true, binding: null }),
    {
      enabled: Boolean(workspaceId),
      refreshIntervalMs: 30_000,
      isEmpty: (response) => response.binding === null
    }
  )
  const terminalBinding = binding.data?.binding ?? null
  const hasTmuxPane = Boolean(terminalBinding?.tmuxSessionName && typeof terminalBinding.tmuxPaneIndex === 'number')
  const hasFocusTarget = hasTmuxPane || Boolean(terminalBinding?.weztermWindowId)
  const canFocus = Boolean(workspaceId && terminalBinding && terminalBinding.status !== 'transport_dead' && hasFocusTarget)
  const canRelaunch = Boolean(workspaceId && terminalBinding && terminalBinding.status !== 'transport_dead' && hasTmuxPane)
  const canPause = Boolean(workspaceId && terminalBinding)
  const actionDisabled = Boolean(busyAction)
  const focusReason = binding.error
    ? `Binding lookup failed: ${binding.error.message}`
    : !terminalBinding
      ? NO_TERMINAL_CONTROL_REASON
      : terminalBinding.status === 'transport_dead'
        ? 'Linked terminal transport is dead.'
        : !hasFocusTarget
          ? 'Binding has no tmux pane or WezTerm window; terminal focus is unavailable.'
          : 'Focus linked terminal.'
  const relaunchReason = !hasTmuxPane
    ? 'Relaunch requires a tmux pane binding; MCP work remains available without terminal control.'
    : focusReason
  const actionTarget = binding.status === 'loading'
    ? 'Checking terminal binding…'
    : binding.status === 'error'
      ? 'Terminal binding unavailable'
      : terminalTargetLabel(terminalBinding)

  const callAgentAction = async (action: 'focus' | 'relaunch' | 'pause', body?: Record<string, unknown>) => {
    if (!workspaceId || busyAction) return
    setBusyAction(action)
    try {
      await fetchJson(`/api/agents/${encodeURIComponent(agentId)}/${action}?workspaceId=${encodeURIComponent(workspaceId)}`, {
        method: 'POST',
        body
      })
      if (action === 'pause') {
        const nextPaused = body?.action === 'pause'
        setIsPaused(nextPaused)
        addToast(`${nextPaused ? 'Paused' : 'Resumed'} ${agent?.displayName || agentId}`, 'success')
      } else {
        addToast(`${action === 'focus' ? 'Focused' : 'Relaunched'} ${agent?.displayName || agentId}`, 'success')
      }
      void refresh()
      void binding.refresh()
    } catch (err) {
      addToast(`${action} failed: ${err instanceof Error ? err.message : String(err)}`, 'error')
    } finally {
      setBusyAction(null)
    }
  }

  return (
    <div className="cockpit-inspector-panel">
      <div className="cockpit-pane-head">
        <h4>Agent</h4>
        <button className="cockpit-icon-btn" onClick={refresh} title="Refresh">↻</button>
      </div>

      {error && <p className="danger-text">{error.message}</p>}
      {status === 'loading' && <p className="muted">Loading…</p>}

      {(status === 'empty' || status === 'ready') && !agent && <p className="muted">Agent {agentId} not currently active.</p>}

      {agent && (
        <>
          <h5 className="cockpit-inspector-title">
            {agent.displayName}
            {agent.isLead && <span className="agent-lead-badge agent-role-badge" style={{ marginLeft: 6 }}>lead</span>}
          </h5>
          {onOpenConversation && (
            <div className="button-row cockpit-inspector-conversation">
              <button type="button" onClick={() => onOpenConversation(agent.id)}>
                Open conversation
              </button>
            </div>
          )}
          <dl className="cockpit-inspector-dl">
            <dt className="muted">Workspace</dt>
            <dd>{agent.workspaceTitle}</dd>
            <dt className="muted">Family</dt>
            <dd>
              {agent.family || '—'}
              {agent.familyPolicy && (
                <span
                  className={`family-policy-badge policy-${agent.familyPolicy.effective ? 'enabled' : 'disabled'}`}
                  data-testid="inspector-family-policy"
                  title={agent.familyPolicy.reason}
                >
                  {agent.familyPolicy.effective
                    ? (agent.familyPolicy.configuredWorkspace === 'enabled' ? 'policy: enabled' : 'policy: eligible')
                    : (agent.familyPolicy.source === 'global' ? 'policy: globally disabled' : 'policy: workspace disabled')}
                </span>
              )}
            </dd>
            {agent.familyPolicy && (
              <>
                <dt className="muted">Family policy</dt>
                <dd data-testid="inspector-family-policy-detail">
                  {agent.familyPolicy.effective ? (
                    <span className="muted">
                      {agent.familyPolicy.configuredWorkspace === 'enabled'
                        ? 'Explicitly enabled for this workspace by operator policy.'
                        : 'Inherited from default — eligible for autonomous dispatch.'}
                    </span>
                  ) : (
                    <span className="danger-text">
                      {agent.familyPolicy.source === 'global'
                        ? `Disabled globally by operator policy — global disable is authoritative.${agent.familyPolicy.reason ? ` Reason: ${agent.familyPolicy.reason}` : ''}`
                        : `Disabled for this workspace by operator policy.${agent.familyPolicy.reason ? ` Reason: ${agent.familyPolicy.reason}` : ''}`}
                    </span>
                  )}
                </dd>
              </>
            )}
            <dt className="muted">Model</dt>
            <dd>{agent.model ?? '—'}</dd>
            <dt className="muted">Roles</dt>
            <dd>
              <AgentRoleEditor
                agentId={agent.id}
                roles={agent.roles}
                isLead={agent.isLead}
                workspaceId={agent.workspaceId}
                displayName={agent.displayName}
                agentStatus={agent.status}
                prReviewAuthorization={agent.effectivePrReviewAuthorization ?? (agent.metadata?.prReviewAuthorization as { workspaceId?: string; aspects?: string[]; source?: string } | null | undefined) ?? null}
                compact
                onRolesUpdated={() => {
                  void refresh()
                }}
                onLeadTransferred={() => {
                  void refresh()
                }}
                onPrReviewAuthorizationUpdated={() => {
                  void refresh()
                }}
              />
            </dd>
            <dt className="muted">Registered</dt>
            <dd>{formatTs(agent.registeredAt)}</dd>
            <dt className="muted">ID</dt>
            <dd><code className="cockpit-mono-small">{agent.id}</code></dd>
          </dl>

          <div className="cockpit-action-panel">
            <div className="cockpit-action-head">
              <div>
                <strong>Operator actions</strong>
                <p className="muted cockpit-action-reason">{actionTarget}</p>
              </div>
              <span className={`status-pill status-${terminalBinding?.status || 'blocked'}`}>
                {binding.status === 'loading' ? 'checking' : binding.status === 'error' ? 'unavailable' : terminalBinding?.status || 'unbound'}
              </span>
            </div>
            {binding.status === 'empty' && (
              <p className="muted cockpit-action-reason">{NO_TERMINAL_CONTROL_REASON}</p>
            )}
            {binding.error && <p className="danger-text">{binding.error.message}</p>}
            <div className="cockpit-inspector-actions">
              <button
                className="primary compact"
                disabled={!canFocus || actionDisabled}
                title={focusReason}
                onClick={() => void callAgentAction('focus')}
              >
                {busyAction === 'focus' ? 'Focusing…' : 'Focus terminal'}
              </button>
              <button
                className="secondary compact"
                disabled={!canRelaunch || actionDisabled}
                title={relaunchReason}
                onClick={() => void callAgentAction('relaunch')}
              >
                {busyAction === 'relaunch' ? 'Relaunching…' : 'Relaunch'}
              </button>
              <button
                className="secondary compact"
                disabled={!canPause || actionDisabled}
                title={canPause ? 'Pause or resume terminal prompt wakeups.' : 'No terminal binding found.'}
                onClick={() => void callAgentAction('pause', { action: isPaused ? 'resume' : 'pause' })}
              >
                {busyAction === 'pause' ? 'Updating…' : isPaused ? 'Resume' : 'Pause'}
              </button>
            </div>
          </div>

          <details className="cockpit-inspector-expander">
            <summary className="muted">Inspect raw</summary>
            <pre className="cockpit-inspector-pre">{JSON.stringify(agent, null, 2)}</pre>
          </details>
        </>
      )}
    </div>
  )
}
