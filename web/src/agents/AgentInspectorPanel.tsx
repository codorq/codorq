import React, { useEffect, useState } from 'react'
import type { NamespaceAgentEntry } from '../types'
import { formatTs } from '../utils'
import { StructuredDataSummary } from '../components'
import { useToast } from '../useToast'
import { AgentRoleEditor } from './AgentRoleEditor'
import {
  buildTerminalAuditRequest,
  downloadTerminalAuditReport,
  postTerminalAudit,
  summarizeTerminalAudit,
  type TerminalAuditResponse
} from './terminalAudit'

type BindingDraft = {
  sessionId: string
  tmuxSessionName: string
  tmuxWindowIndex: string
  tmuxPaneIndex: string
  paneTitle: string
  weztermWindowId: string
}

function errorTextFromResponse(body: unknown, fallback: string): string {
  if (body && typeof body === 'object' && !Array.isArray(body) && typeof (body as { error?: unknown }).error === 'string') {
    return (body as { error: string }).error
  }
  return fallback
}

function bindingToDraft(agent: NamespaceAgentEntry): BindingDraft {
  const binding = agent.terminalBinding
  return {
    sessionId: binding?.sessionId || agent.sessionId || '',
    tmuxSessionName: binding?.tmuxSessionName || '',
    tmuxWindowIndex: typeof binding?.tmuxWindowIndex === 'number' ? String(binding.tmuxWindowIndex) : '0',
    tmuxPaneIndex: typeof binding?.tmuxPaneIndex === 'number' ? String(binding.tmuxPaneIndex) : '',
    paneTitle: binding?.paneTitle || '',
    weztermWindowId: binding?.weztermWindowId || ''
  }
}

function parseNonNegativeInt(raw: string): number | null {
  const value = Number(raw.trim())
  return Number.isInteger(value) && value >= 0 ? value : null
}

export function AgentInspectorPanel({ 
  agent, 
  onClose,
  onAgentUpdated
}: { 
  agent: NamespaceAgentEntry
  onClose: () => void
  onAgentUpdated?: (agent: NamespaceAgentEntry) => void
}) {
  const { addToast } = useToast()
  const controlModeStr = (() => {
    const metaMode = agent.metadata?.terminalMode
    const nonTerminal = agent.metadata?.nonTerminal === true || agent.family === 'human'
    let m: 'none' | 'manual' | 'tmux' | 'tmux+wezterm' = 'tmux'
    if (metaMode === 'none' || agent.family === 'human') {
      m = 'none'
    } else if (metaMode === 'manual' || nonTerminal) {
      m = 'manual'
    } else if (agent.terminalBinding?.weztermWindowId) {
      m = 'tmux+wezterm'
    }
    let deg = false
    let det = ''
    if (m === 'tmux' || m === 'tmux+wezterm') {
      if (!agent.terminalBinding) {
        deg = true
        det = 'missing binding'
      } else if (agent.terminalBinding.status === 'transport_dead' || agent.terminalBinding.status === 'replaced' || agent.terminalBinding.availability === 'unavailable' || (agent.terminalBinding.status === 'stale' && agent.terminalBinding.availability !== 'verified') || agent.terminalBinding.availability === 'unverified') {
        deg = true
        det = `${agent.terminalBinding.status} binding`
      }
    }
    return `${m}${deg ? ` (degraded: ${det})` : agent.terminalBinding?.status === 'stale' && agent.terminalBinding.availability === 'verified' ? ' (client alive; heartbeat stale)' : ''}`
  })()
  const [displayName, setDisplayName] = useState(agent.displayName)
  const [displaySaving, setDisplaySaving] = useState(false)
  const [bindingDraft, setBindingDraft] = useState<BindingDraft>(() => bindingToDraft(agent))
  const [bindingSaving, setBindingSaving] = useState(false)
  const [auditLookback, setAuditLookback] = useState('15')
  const [auditPending, setAuditPending] = useState<'preview' | 'create' | null>(null)
  const [auditPreview, setAuditPreview] = useState<TerminalAuditResponse | null>(null)

  useEffect(() => {
    setDisplayName(agent.displayName)
    setBindingDraft(bindingToDraft(agent))
    setAuditPreview(null)
  }, [agent])

  const updateDisplayName = async () => {
    const next = displayName.trim()
    if (!next || next === agent.displayName || displaySaving) return
    setDisplaySaving(true)
    try {
      const res = await fetch('/api/workspaces/agents/update', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ agentId: agent.id, displayName: next })
      })
      if (!res.ok) throw new Error(await res.text())
      const body = await res.json() as { agent?: Partial<NamespaceAgentEntry> }
      const updated = {
        ...agent,
        ...(body.agent || {}),
        displayName: body.agent?.displayName || next,
        operatorLabel: body.agent?.operatorLabel || body.agent?.displayName || next,
        operatorCallsign: body.agent?.operatorCallsign || body.agent?.displayName || next
      }
      onAgentUpdated?.(updated)
      addToast(`Display name updated: ${updated.displayName}`, 'success')
    } catch (err) {
      setDisplayName(agent.displayName)
      addToast(`Display name update failed: ${err instanceof Error ? err.message : String(err)}`, 'error')
    } finally {
      setDisplaySaving(false)
    }
  }

  const updateTerminalBinding = async () => {
    const tmuxWindowIndex = parseNonNegativeInt(bindingDraft.tmuxWindowIndex)
    const tmuxPaneIndex = parseNonNegativeInt(bindingDraft.tmuxPaneIndex)
    const tmuxSessionName = bindingDraft.tmuxSessionName.trim()
    if (!tmuxSessionName || tmuxWindowIndex === null || tmuxPaneIndex === null) {
      addToast('tmux session, window index, and pane index are required.', 'error')
      return
    }
    setBindingSaving(true)
    addToast('Applying terminal binding...', 'info')
    const qs = new URLSearchParams({ workspaceId: agent.workspaceId }).toString()
    try {
      const res = await fetch(`/api/agents/${encodeURIComponent(agent.id)}/binding?${qs}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionId: bindingDraft.sessionId.trim() || undefined,
          tmuxSessionName,
          tmuxWindowIndex,
          tmuxPaneIndex,
          paneTitle: bindingDraft.paneTitle.trim() || undefined,
          weztermWindowId: bindingDraft.weztermWindowId.trim() || undefined
        })
      })
      const body = await res.json() as {
        error?: string
        binding?: NamespaceAgentEntry['terminalBinding']
        titleApplied?: boolean
        titleWarning?: string
      }
      if (!res.ok) throw new Error(errorTextFromResponse(body, `HTTP ${res.status}`))
      const updated = { ...agent, terminalBinding: body.binding || null }
      onAgentUpdated?.(updated)
      if (body.titleWarning) {
        addToast(`Terminal binding saved; pane title not applied: ${body.titleWarning}`, 'error')
      } else {
        addToast(body.titleApplied ? 'Terminal binding saved and pane title applied.' : 'Terminal binding saved.', 'success')
      }
    } catch (err) {
      addToast(`Terminal binding update failed: ${err instanceof Error ? err.message : String(err)}`, 'error')
    } finally {
      setBindingSaving(false)
    }
  }

  const runTerminalAudit = async (previewOnly: boolean) => {
    if (auditPending) return
    const mode = previewOnly ? 'preview' : 'create'
    setAuditPending(mode)
    try {
      const result = await postTerminalAudit(buildTerminalAuditRequest({
        workspaceId: agent.workspaceId,
        targetAgentId: agent.id,
        targetSessionId: agent.terminalBinding?.sessionId || agent.sessionId,
        lookbackMinutes: Number(auditLookback),
        previewOnly
      }))
      setAuditPreview(result)
      if (previewOnly) {
        addToast(`Audit preview ready: ${summarizeTerminalAudit(result.snapshot)}`, 'success')
      } else {
        addToast(result.task ? `Analysis task created: ${result.task.title}` : 'Analysis task created.', 'success')
      }
    } catch (err) {
      addToast(`Terminal audit failed: ${err instanceof Error ? err.message : String(err)}`, 'error')
    } finally {
      setAuditPending(null)
    }
  }

  return (
    <div className="agent-inspector side-panel">
      <header className="side-panel-head">
        <div className="header-main">
          <h3>Agent Details</h3>
          <span className="muted">{agent.id}</span>
        </div>
        <button className="btn-close" onClick={onClose}>✕</button>
      </header>

      <div className="side-panel-body panel-content">
        <section className="inspector-section">
          <h4>Identity</h4>
          <div className="details-grid">
            <label className="detail-row detail-row-editable">
              <span>Display name</span>
              <input
                value={displayName}
                onChange={(event) => setDisplayName(event.target.value)}
                onBlur={() => void updateDisplayName()}
                disabled={displaySaving}
              />
            </label>
            <div className="detail-row">
              <label>Backend ID</label>
              <code>{agent.id}</code>
            </div>
            {agent.logicalName && (
              <div className="detail-row">
                <label>Logical name</label>
                <code>{agent.logicalName}</code>
              </div>
            )}
            <div className="detail-row">
              <label>Family</label>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <span className="chip family-chip">{agent.family}</span>
                {agent.familyPolicy && (
                  <span
                    className={`chip ${agent.familyPolicy.effective ? 'status-live' : 'status-blocked'}`}
                    data-testid="agent-inspector-family-policy"
                  >
                    {agent.familyPolicy.effective
                      ? (agent.familyPolicy.configuredWorkspace === 'enabled' ? 'policy: enabled' : 'policy: eligible')
                      : (agent.familyPolicy.source === 'global' ? 'policy: globally disabled' : 'policy: workspace disabled')}
                  </span>
                )}
              </div>
            </div>
            {agent.familyPolicy && (
              <div className="detail-row" data-testid="agent-inspector-policy-detail">
                <label>Family policy</label>
                <span className={agent.familyPolicy.effective ? 'muted' : 'danger-text'}>
                  {agent.familyPolicy.effective
                    ? (agent.familyPolicy.configuredWorkspace === 'enabled'
                      ? 'Explicitly enabled for this workspace'
                      : 'Inherited (eligible for autonomous dispatch)')
                    : (agent.familyPolicy.source === 'global'
                      ? `Globally disabled${agent.familyPolicy.reason ? ` (${agent.familyPolicy.reason})` : ''}`
                      : `Disabled for workspace${agent.familyPolicy.reason ? ` (${agent.familyPolicy.reason})` : ''}`)}
                </span>
              </div>
            )}
            <div className="detail-row">
              <label>Model</label>
              <span className="chip model-chip">{agent.model || 'unknown'}</span>
            </div>
            <div className="detail-row">
              <label>Workspace</label>
              <span>{agent.workspaceTitle} ({agent.workspaceId})</span>
            </div>
            <div className="detail-row">
              <label>Control Mode</label>
              <span className="chip model-chip" style={{ textTransform: 'none' }}>{controlModeStr}</span>
            </div>
          </div>
        </section>

        <section className="inspector-section">
          <h4>Roles</h4>
          <AgentRoleEditor
            agentId={agent.id}
            roles={agent.roles}
            isLead={agent.isLead}
            leadState={agent.leadState}
            agentStatus={agent.status}
            workspaceId={agent.workspaceId}
            displayName={agent.displayName}
            prReviewAuthorization={agent.effectivePrReviewAuthorization ?? (agent.metadata?.prReviewAuthorization as { workspaceId?: string; aspects?: string[]; source?: string } | null | undefined) ?? null}
            onRolesUpdated={(newRoles) => {
              onAgentUpdated?.({ ...agent, roles: newRoles })
            }}
            onLeadTransferred={() => {
              onAgentUpdated?.({ ...agent, isLead: true, leadState: 'locked' })
            }}
            onPrReviewAuthorizationUpdated={(auth) => {
              onAgentUpdated?.({
                ...agent,
                metadata: { ...(agent.metadata ?? {}), prReviewAuthorization: auth },
                effectivePrReviewAuthorization: auth && auth.aspects?.length
                  ? {
                      workspaceId: auth.workspaceId || agent.workspaceId,
                      aspects: auth.aspects,
                      source: auth.source === 'workspace_policy' ? 'workspace_policy' : 'operator_web'
                    }
                  : null
              })
            }}
          />
        </section>

        <section className="inspector-section">
          <h4>Terminal Binding</h4>
          <div className="details-grid terminal-binding-editor">
            <label className="detail-row detail-row-editable">
              <span>Session ID</span>
              <input value={bindingDraft.sessionId} onChange={(event) => setBindingDraft((current) => ({ ...current, sessionId: event.target.value }))} />
            </label>
            <label className="detail-row detail-row-editable">
              <span>tmux session</span>
              <input value={bindingDraft.tmuxSessionName} onChange={(event) => setBindingDraft((current) => ({ ...current, tmuxSessionName: event.target.value }))} placeholder="codorq" />
            </label>
            <label className="detail-row detail-row-editable">
              <span>tmux window</span>
              <input value={bindingDraft.tmuxWindowIndex} onChange={(event) => setBindingDraft((current) => ({ ...current, tmuxWindowIndex: event.target.value }))} />
            </label>
            <label className="detail-row detail-row-editable">
              <span>tmux pane</span>
              <input value={bindingDraft.tmuxPaneIndex} onChange={(event) => setBindingDraft((current) => ({ ...current, tmuxPaneIndex: event.target.value }))} placeholder="3" />
            </label>
            <label className="detail-row detail-row-editable">
              <span>Pane title</span>
              <input value={bindingDraft.paneTitle} onChange={(event) => setBindingDraft((current) => ({ ...current, paneTitle: event.target.value }))} placeholder="auto from display name, role, model" />
            </label>
            <label className="detail-row detail-row-editable">
              <span>WezTerm pane</span>
              <input value={bindingDraft.weztermWindowId} onChange={(event) => setBindingDraft((current) => ({ ...current, weztermWindowId: event.target.value }))} placeholder="optional" />
            </label>
          </div>
          <button onClick={() => void updateTerminalBinding()} disabled={bindingSaving}>
            {bindingSaving ? 'Saving...' : 'Save & Apply Terminal Binding'}
          </button>
          {agent.terminalBinding && (
            <p className="muted">
              Current: {agent.terminalBinding.tmuxSessionName || 'tmux?'}:{agent.terminalBinding.tmuxWindowIndex ?? 0}.{agent.terminalBinding.tmuxPaneIndex ?? '?'} · {agent.terminalBinding.status}
            </p>
          )}
        </section>

        <section className="inspector-section terminal-audit-panel">
          <h4>Terminal Audit</h4>
          <div className="details-grid">
            <label className="detail-row detail-row-editable">
              <span>Lookback minutes</span>
              <input
                type="number"
                min={1}
                max={120}
                value={auditLookback}
                onChange={(event) => {
                  setAuditLookback(event.target.value)
                  setAuditPreview(null)
                }}
              />
            </label>
            <div className="detail-row">
              <label>Scope</label>
              <span>{agent.terminalBinding?.sessionId || agent.sessionId ? 'selected agent/session' : 'selected agent'}</span>
            </div>
          </div>
          <div className="button-row compact-actions terminal-audit-actions">
            <button
              type="button"
              className="btn-secondary"
              onClick={() => void runTerminalAudit(true)}
              disabled={auditPending !== null}
            >
              {auditPending === 'preview' ? 'Previewing...' : 'Preview Redacted Audit'}
            </button>
            <button
              type="button"
              onClick={() => void runTerminalAudit(false)}
              disabled={auditPending !== null || !auditPreview}
              title={!auditPreview ? 'Preview redacted excerpts before creating an analysis task' : 'Create terminal transcript analysis task'}
            >
              {auditPending === 'create' ? 'Creating...' : 'Create Analysis Task'}
            </button>
            <button
              type="button"
              className="btn-secondary"
              disabled={!auditPreview?.supportReportMarkdown}
              onClick={() => auditPreview && downloadTerminalAuditReport(`codorq-terminal-audit-${agent.workspaceId}-${agent.id}.md`, auditPreview.supportReportMarkdown)}
            >
              Download Report
            </button>
          </div>
          {auditPreview && (
            <div className="terminal-audit-preview">
              <div className="terminal-audit-summary">{summarizeTerminalAudit(auditPreview.snapshot)}</div>
              <pre>{auditPreview.supportReportMarkdown}</pre>
            </div>
          )}
        </section>

        <section className="inspector-section">
          <h4>Current Context</h4>
          <div className="details-grid">
            <div className="detail-row">
              <label>Current task</label>
              <span>{agent.currentTaskTitle || <span className="muted">none</span>}</span>
            </div>
            <div className="detail-row">
              <label>Queue depth</label>
              <span>{agent.queueDepth} tasks ready</span>
            </div>
            <div className="detail-row">
              <label>Lead status</label>
              <span>{agent.isLead ? `lead (${agent.leadState})` : 'not lead'}</span>
            </div>
          </div>
        </section>

        <section className="inspector-section">
          <h4>Runtime</h4>
          <div className="details-grid">
            <div className="detail-row">
              <label>Status</label>
              <span className={`status-pill status-${agent.status}`}>{agent.status}</span>
            </div>
            <div className="detail-row">
              <label>Heartbeat</label>
              <span>{formatTs(agent.updatedAt)}</span>
            </div>
            <div className="detail-row">
              <label>Registered</label>
              <span>{formatTs(agent.registeredAt)}</span>
            </div>
          </div>
        </section>

        {agent.metadata && Object.keys(agent.metadata).length > 0 && (
          <section className="inspector-section">
            <h4>Raw Metadata</h4>
            <StructuredDataSummary data={agent.metadata} />
          </section>
        )}
      </div>
    </div>
  )
}
