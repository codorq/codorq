import React, { useState, useEffect } from 'react'
import type { NamespaceAgentEntry } from '../types'
import { useToast } from '../useToast'
import { activateOnEnterOrSpace } from '../a11y'

type AgentBinding = {
  id?: string
  status: 'live' | 'stale' | 'transport_dead' | 'replaced'
  availability?: 'verified' | 'unverified' | 'unavailable'
  availabilityCheckedAt?: string
  sessionId?: string
  tmuxSessionName?: string
  tmuxWindowIndex?: number
  tmuxPaneIndex?: number
  tmuxPaneId?: string
  weztermWindowId?: string
  paneTitle?: string
  lastHeartbeatAt?: string
  updatedAt?: string
  contextUsage?: {
    pct: number
    source: string
    measuredAt: string
    overWindow?: boolean
    calibrated?: boolean
  }
}

function formatBindingDraft(binding: AgentBinding | null | undefined): string {
  if (!binding?.tmuxSessionName || typeof binding.tmuxPaneIndex !== 'number') return ''
  return `${binding.tmuxSessionName}:${binding.tmuxWindowIndex ?? 0}.${binding.tmuxPaneIndex}`
}

async function readSendInputError(res: Response): Promise<string> {
  const text = await res.text().catch(() => '')
  if (!text) return `HTTP ${res.status}`
  try {
    const body = JSON.parse(text) as { error?: string; reason?: string }
    return body.error || body.reason || text
  } catch {
    return text
  }
}

export function isAgentPaused(agent: Pick<NamespaceAgentEntry, 'paused' | 'metadata'>): boolean {
  return agent.paused === true || agent.metadata?.paused === true
}

export function isMcpOnlyTerminalAgent(agent: Pick<NamespaceAgentEntry, 'family' | 'metadata'>): boolean {
  const terminalMode = agent.metadata?.terminalMode
  return (
    agent.metadata?.nonTerminal === true ||
    terminalMode === 'none' ||
    terminalMode === 'manual' ||
    terminalMode === 'non_tmux' ||
    agent.family === 'human'
  )
}

export function describeTerminalControlUnavailable(agent: Pick<NamespaceAgentEntry, 'family' | 'metadata'>): string {
  return isMcpOnlyTerminalAgent(agent)
    ? 'MCP work is available; terminal focus, relaunch, title repair, and prompt wake are unavailable without tmux/WezTerm control.'
    : 'No terminal binding found. MCP work may still be available; terminal focus, relaunch, title repair, and prompt wake require a live binding.'
}

export function AgentRosterRow({ 
  agent, 
  onSelect,
  isSelected,
  onAgentUpdated,
  onOpenConversation
}: { 
  agent: NamespaceAgentEntry
  onSelect: (agent: NamespaceAgentEntry) => void
  isSelected: boolean
  onAgentUpdated?: (agent: NamespaceAgentEntry) => void
  onOpenConversation?: (agent: NamespaceAgentEntry) => void
}) {
  const [now, setNow] = useState(Date.now())
  const { addToast } = useToast()

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 5000)
    return () => clearInterval(timer)
  }, [])

  const heartbeatAt = agent.lastHeartbeatAt || agent.sessionUpdatedAt || agent.updatedAt
  const heartbeatAgeMs = now - new Date(heartbeatAt).getTime()
  const isStale = heartbeatAgeMs > 35 * 60 * 1000 // 35 min (default TTL + buffer)
  
  const formatHeartbeat = (ms: number) => {
    if (ms < 60000) return `${Math.floor(ms / 1000)}s`
    if (ms < 3600000) return `${Math.floor(ms / 60000)}m`
    return `${Math.floor(ms / 3600000)}h`
  }

  const [paused, setPaused] = useState(() => isAgentPaused(agent))
  const [pending, setPending] = useState<'focus' | 'relaunch' | 'pause' | 'capacity-clear' | 'close' | null>(null)
  const [confirmClose, setConfirmClose] = useState(false)
  const [sendInput, setSendInput] = useState('')
  const [sendPending, setSendPending] = useState(false)
  const [binding, setBinding] = useState<AgentBinding | null>(agent.terminalBinding || null)
  const status = agent.status === 'transport_dead' || agent.status === 'expired' || binding?.availability === 'unavailable' || binding?.status === 'replaced'
    ? 'dead'
    : agent.isLive === false || isStale || binding?.availability === 'unverified'
      ? 'stale'
      : agent.status === 'idle'
        ? 'idle'
        : 'live'
  const isTransportDead = agent.status === 'transport_dead'

  const [bindingLoading, setBindingLoading] = useState(false)
  const [bindingError, setBindingError] = useState<string | null>(null)
  const [displayDraft, setDisplayDraft] = useState(agent.displayName)
  const [displaySaving, setDisplaySaving] = useState(false)
  const [makeLeadPending, setMakeLeadPending] = useState(false)

  useEffect(() => {
    setDisplayDraft(agent.displayName)
  }, [agent.displayName])

  useEffect(() => {
    setPaused(isAgentPaused(agent))
  }, [agent.id, agent.paused, agent.metadata?.paused])

  useEffect(() => {
    if (agent.terminalBinding !== undefined) {
      setBinding(agent.terminalBinding || null)
      setBindingLoading(false)
      setBindingError(null)
      return
    }
    const controller = new AbortController()
    const loadBinding = async () => {
      setBindingLoading(true)
      setBindingError(null)
      const qs = new URLSearchParams({ workspaceId: agent.workspaceId }).toString()
      try {
        const res = await fetch(`/api/agents/${encodeURIComponent(agent.id)}/binding?${qs}`, {
          signal: controller.signal
        })
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`)
        }
        const body = await res.json() as { ok?: boolean; binding?: AgentBinding | null; availability?: AgentBinding['availability']; checkedAt?: string; error?: string }
        if (controller.signal.aborted) return
        if (body.ok === false) {
          throw new Error(body.error || 'Binding lookup failed')
        }
        setBinding(body.binding ? { ...body.binding, availability: body.availability, availabilityCheckedAt: body.checkedAt } : null)
      } catch (err) {
        if (controller.signal.aborted) return
        setBinding(null)
        setBindingError(err instanceof Error ? err.message : String(err))
      } finally {
        if (!controller.signal.aborted) setBindingLoading(false)
      }
    }
    void loadBinding()
    return () => controller.abort()
  }, [agent.id, agent.workspaceId, agent.terminalBinding])

  const paneTakeover = agent.metadata?.paneTakeover && typeof agent.metadata.paneTakeover === 'object'
    ? agent.metadata.paneTakeover as { at?: string; replacedAgentId?: string; replacedDisplayName?: string; tmuxPaneId?: string | null }
    : null
  const hasTmuxPane = Boolean(binding?.tmuxSessionName && typeof binding.tmuxPaneIndex === 'number')
  const hasFocusTarget = hasTmuxPane || Boolean(binding?.weztermWindowId)
  const canUseBinding = Boolean(binding)
  const canFocus = canUseBinding && hasFocusTarget
  const canRelaunch = canUseBinding && hasTmuxPane
  const canSendInput = canUseBinding && hasTmuxPane
  const canPause = Boolean(binding)
  const mcpOnlyTerminal = isMcpOnlyTerminalAgent(agent)
  const noTerminalControlReason = describeTerminalControlUnavailable(agent)
  const { controlMode, isDegraded, degradedDetail } = (() => {
    const metaMode = agent.metadata?.terminalMode
    let m: 'none' | 'manual' | 'tmux' | 'tmux+wezterm' = 'tmux'
    if (metaMode === 'none' || agent.family === 'human') {
      m = 'none'
    } else if (metaMode === 'manual' || metaMode === 'non_tmux' || agent.metadata?.nonTerminal === true) {
      m = 'manual'
    } else if (binding?.weztermWindowId) {
      m = 'tmux+wezterm'
    }
    let deg = false
    let det = ''
    if (m === 'tmux' || m === 'tmux+wezterm') {
      if (!binding) {
        deg = true
        det = 'missing binding'
      } else if (binding.status === 'transport_dead' || binding.status === 'replaced' || binding.availability === 'unavailable' || (binding.status === 'stale' && binding.availability !== 'verified') || binding.availability === 'unverified') {
        deg = true
        det = `${binding.status} binding`
      }
    }
    return { controlMode: m, isDegraded: deg, degradedDetail: det || (binding?.status === 'stale' && binding.availability === 'verified' ? 'client alive; heartbeat stale' : '') }
  })()
  // The stable pane id is the identifier; the coordinate is a mutable position and is labelled as
  // such, so a layout change never reads as a different pane.
  const terminalLabel = binding
    ? [
        binding.paneTitle || null,
        binding.tmuxPaneId ? `pane ${binding.tmuxPaneId}` : null,
        hasTmuxPane
          ? `${binding.tmuxPaneId ? 'position ' : ''}${binding.tmuxSessionName}:${binding.tmuxWindowIndex ?? 0}.${binding.tmuxPaneIndex}`
          : null,
        binding.sessionId ? `session ${binding.sessionId.slice(0, 8)}` : null
      ].filter(Boolean).join(' · ')
    : bindingLoading
      ? 'checking binding...'
      : mcpOnlyTerminal
        ? 'MCP-only; no terminal control'
        : 'not bound'
  const focusUnavailableReason = bindingError
    ? `Binding lookup failed: ${bindingError}`
    : !binding
      ? noTerminalControlReason
      : !hasFocusTarget
          ? 'Binding has no tmux pane or WezTerm window; terminal focus is unavailable.'
          : 'Focus terminal'
  const tmuxUnavailableReason = bindingError
    ? `Binding lookup failed: ${bindingError}`
    : !binding
      ? noTerminalControlReason
      : !hasTmuxPane
          ? 'Binding has no tmux pane; prompt wake and relaunch require tmux control.'
          : undefined

  const callAction = async (
    action: 'focus' | 'relaunch' | 'pause' | 'capacity-clear',
    body?: Record<string, unknown>
  ): Promise<{ ok: true; data?: Record<string, unknown> } | { ok: false; error: string }> => {
    const qs = new URLSearchParams({ workspaceId: agent.workspaceId }).toString()
    try {
      const res = await fetch(`/api/agents/${encodeURIComponent(agent.id)}/${action}?${qs}`, {
        method: 'POST',
        // Always declared, including for bodyless actions: the API rejects mutating requests that
        // do not declare JSON, which is what keeps a cross-origin simple POST out (task 303921c8).
        headers: { 'content-type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined
      })
      if (!res.ok) {
        const txt = await res.text().catch(() => '')
        return { ok: false, error: txt || `HTTP ${res.status}` }
      }
      const data = await res.json().catch(() => undefined) as Record<string, unknown> | undefined
      return { ok: true, data }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  const onCloseInactive = async (e: React.MouseEvent) => {
    e.stopPropagation()
    if (pending) return
    if (!confirmClose) { setConfirmClose(true); return }
    setPending('close')
    try {
      const res = await fetch(`/api/workspaces/agents/unregister?namespace=${encodeURIComponent(agent.namespace || (typeof agent.metadata?.namespace === 'string' ? agent.metadata.namespace : 'work'))}`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ agentId: agent.id, reason: 'operator', inactiveOnly: true })
      })
      const result = await res.json()
      if (!res.ok || !result.ok) throw new Error(result.error || 'Agent changed; refresh before closing it.')
      onAgentUpdated?.({ ...agent, status: 'expired', isLive: false, exitReason: 'operator', endState: 'closed' })
      setConfirmClose(false)
      addToast(`Closed ${agent.displayName}; history retained.`, 'success')
    } catch (error) {
      addToast(error instanceof Error ? error.message : String(error), 'error')
    } finally { setPending(null) }
  }

  const onFocus = async (e: React.MouseEvent) => {
    e.stopPropagation()
    if (!canFocus || pending) return
    setPending('focus')
    const r = await callAction('focus')
    setPending(null)
    if (!r.ok) addToast(`Focus failed: ${r.error}`, 'error')
    else if (r.data?.weztermActivated) addToast(`Focused ${agent.displayName}`, 'success')
    else addToast(`Selected ${formatBindingDraft(binding) || agent.displayName}; add WezTerm pane id for OS focus`, 'info')
  }

  const onRelaunch = async (e: React.MouseEvent) => {
    e.stopPropagation()
    if (!canRelaunch || pending) return
    setPending('relaunch')
    const r = await callAction('relaunch')
    setPending(null)
    if (!r.ok) addToast(`Relaunch failed: ${r.error}`, 'error')
    else addToast(`${agent.displayName} relaunched`, 'success')
  }

  const onPauseToggle = async (e: React.MouseEvent) => {
    e.stopPropagation()
    if (!canPause || pending) return
    const nextAction = paused ? 'resume' : 'pause'
    setPending('pause')
    setPaused(!paused)
    const r = await callAction('pause', { action: nextAction })
    setPending(null)
    if (!r.ok) {
      setPaused(paused)
      addToast(`${nextAction} failed: ${r.error}`, 'error')
    } else {
      const persistedPaused = r.data?.paused === true ? true : nextAction === 'pause'
      onAgentUpdated?.({
        ...agent,
        paused: persistedPaused,
        metadata: {
          ...(agent.metadata || {}),
          paused: persistedPaused
        }
      })
      addToast(`${nextAction === 'pause' ? 'Paused' : 'Resumed'} ${agent.displayName}`, 'success')
    }
  }

  const capacitySuppression = agent.capacitySuppression
  const capacityPaused = capacitySuppression?.active === true
  const capacityReason = typeof capacitySuppression?.reason === 'string'
    ? capacitySuppression.reason
    : 'Provider capacity is suppressed for automated wakes.'
  const capacityRetry = typeof capacitySuppression?.nextRetryAt === 'string'
    ? `Retry after ${capacitySuppression.nextRetryAt}`
    : 'Operator clearance required'
  const onClearCapacity = async (e: React.MouseEvent) => {
    e.stopPropagation()
    if (!capacityPaused || pending) return
    setPending('capacity-clear')
    const result = await callAction('capacity-clear')
    setPending(null)
    if (!result.ok) {
      addToast(`Capacity resume failed: ${result.error}`, 'error')
      return
    }
    addToast(`Automated wakes resumed for ${agent.displayName}`, 'success')
    onAgentUpdated?.({ ...agent, capacitySuppression: undefined })
  }

  const doSendInput = async (input: string, enter = true) => {
    if (!canSendInput || sendPending || !input) return
    setSendPending(true)
    const qs = new URLSearchParams({ workspaceId: agent.workspaceId }).toString()
    try {
      const res = await fetch(`/api/agents/${encodeURIComponent(agent.id)}/send-input?${qs}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ input, enter })
      })
      if (!res.ok) {
        addToast(`Send refused: ${await readSendInputError(res)}`, 'error')
      } else {
        addToast(`Delivered "${input}" to ${formatBindingDraft(binding) || agent.displayName}`, 'success')
      }
    } catch (err) {
      addToast(`Send failed: ${err instanceof Error ? err.message : String(err)}`, 'error')
    } finally {
      setSendPending(false)
    }
  }

  const onSendC = (e: React.MouseEvent) => {
    e.stopPropagation()
    doSendInput('c')
  }

  const onSendCustom = (e: React.SyntheticEvent) => {
    e.stopPropagation()
    e.preventDefault()
    if (!sendInput.trim()) return
    doSendInput(sendInput.trim())
    setSendInput('')
  }

  const onSaveDisplayName = async (e: React.SyntheticEvent) => {
    e.stopPropagation()
    e.preventDefault()
    const next = displayDraft.trim()
    if (!next || next === agent.displayName || displaySaving) return
    setDisplaySaving(true)
    try {
      const res = await fetch('/api/workspaces/agents/update', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ agentId: agent.id, displayName: next })
      })
      if (!res.ok) {
        const txt = await res.text().catch(() => '')
        throw new Error(txt || `HTTP ${res.status}`)
      }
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
      setDisplayDraft(agent.displayName)
      addToast(`Display name update failed: ${err instanceof Error ? err.message : String(err)}`, 'error')
    } finally {
      setDisplaySaving(false)
    }
  }

  const onMakeLead = async (e: React.MouseEvent) => {
    e.stopPropagation()
    if (makeLeadPending) return
    setMakeLeadPending(true)
    try {
      const res = await fetch('/api/workspaces/lead', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ workspaceId: agent.workspaceId, agentId: agent.id, operatorOverride: true })
      })
      if (!res.ok) {
        const txt = await res.text().catch(() => '')
        throw new Error(txt || `HTTP ${res.status}`)
      }
      addToast(`${agent.displayName} set as workspace lead`, 'success')
      onAgentUpdated?.({ ...agent, isLead: true, leadState: 'locked' })
    } catch (err) {
      addToast(`Make lead failed: ${err instanceof Error ? err.message : String(err)}`, 'error')
    } finally {
      setMakeLeadPending(false)
    }
  }

  return (
    <tr 
      className={`roster-row ${isSelected ? 'selected' : ''} status-${status}`}
      role="button"
      tabIndex={0}
      aria-selected={isSelected}
      onClick={() => onSelect(agent)}
      onKeyDown={(event) => activateOnEnterOrSpace(event, () => onSelect(agent))}
    >
      <td className="agent-display-cell">
        <div className="agent-identity-group">
          <form className="agent-display-form" onSubmit={onSaveDisplayName} onClick={e => e.stopPropagation()}>
            <input
              className="agent-display-input"
              value={displayDraft}
              onChange={e => setDisplayDraft(e.target.value)}
              onBlur={onSaveDisplayName}
              disabled={displaySaving}
              aria-label={`Display name for ${agent.id}`}
            />
          </form>
          <code className="backend-agent-id-muted" title={agent.id}>{agent.id}</code>
        </div>
      </td>
      <td>
        <div className="family-model">
          <span
            className={`chip family-chip${agent.familyPolicy && !agent.familyPolicy.effective ? ' family-policy-disabled' : ''}`}
            title={agent.familyPolicy && !agent.familyPolicy.effective
              ? `Family ${agent.family} disabled by ${agent.familyPolicy.source} policy${agent.familyPolicy.reason ? `: ${agent.familyPolicy.reason}` : ''}`
              : agent.familyPolicy?.configuredWorkspace === 'enabled'
                ? `Family ${agent.family} explicitly enabled for workspace`
                : agent.family}
          >
            {agent.family}
          </span>
          {agent.model && <span className="chip model-chip">{agent.model}</span>}
        </div>
      </td>
      <td>
        <div className="roles-list">
          {agent.roles.map(role => (
            <span key={role} className="chip role-chip">{role}</span>
          ))}
          {agent.isLead && <span className="chip lead-chip">{agent.leadState ? `lead (${agent.leadState})` : 'lead'}</span>}
        </div>
      </td>
      <td>
        <span className="workspace-link">{agent.workspaceTitle}</span>
      </td>
      <td className="task-cell">
        {agent.currentTaskTitle ? (
          <span className="active-task">{agent.currentTaskTitle}</span>
        ) : (
          <span className="muted">none</span>
        )}
      </td>
      <td className="heartbeat-cell">
        <span className={`heartbeat-ticker ${isStale ? 'stale' : 'live'}`}>
          {formatHeartbeat(heartbeatAgeMs)}
        </span>
      </td>
      <td className="terminal-cell">
        <div className="terminal-binding-summary">
          <div className="terminal-mode-label">
            <span className={`chip mode-chip mode-${controlMode} ${isDegraded ? 'degraded' : ''}`}>
              {controlMode}{degradedDetail ? ` (${degradedDetail})` : ''}
            </span>
          </div>
          {controlMode === 'none' || controlMode === 'manual' ? (
            <div className="terminal-fallback-note" title={noTerminalControlReason}>
              <strong>MCP work available</strong>
              <span>Terminal wake unavailable</span>
            </div>
          ) : (
            <>
              <button
                className="terminal-binding-button"
                type="button"
                onClick={(e) => {
                  e.stopPropagation()
                  onSelect(agent)
                }}
                title={bindingError || terminalLabel || 'Open agent details to edit terminal binding'}
              >
                {formatBindingDraft(binding) || 'not bound'}
              </button>
              {binding?.status && <span className={`terminal-binding-status terminal-${binding.status}`}>{binding.status === 'stale' ? 'heartbeat stale' : binding.status}</span>}
            </>
          )}
        </div>
      </td>
      <td className="context-cell">
        {binding?.contextUsage && typeof binding.contextUsage.pct === 'number' ? (() => {
          const pct = binding.contextUsage.pct
          const over = binding.contextUsage.overWindow === true
          // An uncalibrated pct is not comparable with the thresholds and the runtime sends no
          // directive for it, so a colour here would read as coverage the pane does not have.
          if (binding.contextUsage.calibrated === false) {
            return (
              <span
                className="context-usage context-uncalibrated"
                data-testid="context-uncalibrated"
                title={`context unmanaged: model window unknown, no compact directive is sent (${binding.contextUsage.source}, ~${Math.round(pct)}%)`}
              >
                unmanaged
              </span>
            )
          }
          // Thresholds mirror DEFAULT_CONTEXT_POLICY (soft 55, hard 75). High == the
          // context_overflow_risk condition, surfaced visibly on the row.
          const level = over || pct >= 75 ? 'high' : pct >= 55 ? 'medium' : 'low'
          const title = `context ${pct.toFixed(1)}% (${binding.contextUsage.source}${over ? ', over window' : ''})${binding.contextUsage.measuredAt ? ` at ${binding.contextUsage.measuredAt}` : ''}`
          return (
            <span
              className={`context-usage context-${level}${level === 'high' ? ' context-overflow-risk' : ''}`}
              title={title}
            >
              {Math.round(pct)}%{over ? ' ⚠' : ''}
            </span>
          )
        })() : (
          <span className="muted">—</span>
        )}
      </td>
      <td className="queue-cell">
        {agent.queueDepth > 0 ? (
          <span className="badge queue-badge">{agent.queueDepth}</span>
        ) : (
          <span className="muted">0</span>
        )}
      </td>
      <td className="status-cell">
        {paneTakeover && (
          <span
            className="status-pill status-warn"
            data-testid="pane-takeover-warning"
            title={`Took over pane ${paneTakeover.tmuxPaneId ?? ''} from live agent ${paneTakeover.replacedDisplayName ?? paneTakeover.replacedAgentId ?? ''} at ${paneTakeover.at ?? ''}. Verify both identities before routing work.`}
          >
            pane takeover
          </span>
        )}
        {capacityPaused && (
          <div className="capacity-suppression-status" title={capacityReason}>
            <span className="status-pill status-capacity-paused">capacity paused</span>
            <small>{capacityRetry}</small>
            <button type="button" className="btn-icon" onClick={onClearCapacity} disabled={pending !== null}>
              {pending === 'capacity-clear' ? '…' : 'Resume'}
            </button>
          </div>
        )}
        {agent.familyPolicy && !agent.familyPolicy.effective && (
          <div
            className="family-policy-status"
            data-testid="family-policy-status"
            title={agent.familyPolicy.reason || `Family ${agent.family} disabled by ${agent.familyPolicy.source} policy`}
          >
            <span className="status-pill status-policy-disabled">
              {agent.familyPolicy.source === 'global' ? 'globally disabled' : 'policy disabled'}
            </span>
            {agent.familyPolicy.reason && (
              <small className="policy-reason" title={agent.familyPolicy.reason}>
                {agent.familyPolicy.reason}
              </small>
            )}
          </div>
        )}
        <span className={`status-pill status-${status}`} title={agent.exitReason || (status === 'dead' ? 'No end reason was recorded' : undefined)}>{status === 'dead' ? (agent.endState === 'closed' ? 'closed' : agent.endState === 'lost' ? 'connection lost' : 'end unknown') : status}</span>
      </td>
      <td className="actions-cell">
        <div className="actions-row">
          {status === 'dead' && agent.endState !== 'closed' && (
            <>
              <button className="btn-icon" onClick={onCloseInactive} disabled={Boolean(pending)} title="Close this inactive record; keep history and allow identity resume">
                {pending === 'close' ? 'Closing…' : confirmClose ? 'Confirm close' : 'Close record'}
              </button>
              {confirmClose && <button className="btn-icon" onClick={e => { e.stopPropagation(); setConfirmClose(false) }}>Cancel</button>}
            </>
          )}
          <button
            className="btn-icon btn-edit-agent"
            onClick={(e) => {
              e.stopPropagation()
              onSelect(agent)
            }}
            title="Edit agent details"
          >Edit</button>
          {onOpenConversation && (
            <button
              className="btn-icon"
              onClick={(e) => {
                e.stopPropagation()
                onOpenConversation(agent)
              }}
              title={`Conversation with ${agent.displayName || agent.id}`}
              aria-label={`Open conversation with ${agent.displayName || agent.id}`}
            >💬</button>
          )}
          <button
            className="btn-icon"
            onClick={onFocus}
            disabled={!canFocus || pending === 'focus'}
            title={focusUnavailableReason}
          >👁</button>
          <button
            className="btn-icon"
            onClick={onRelaunch}
            disabled={!canRelaunch || pending === 'relaunch'}
            title={tmuxUnavailableReason || 'Relaunch agent CLI in pane'}
          >↺</button>
          <button
            className="btn-icon"
            onClick={onPauseToggle}
            disabled={!canPause || pending === 'pause'}
            title={!binding ? noTerminalControlReason : paused ? 'Resume task execution' : 'Pause task execution'}
          >{paused ? '▶' : '⏸'}</button>
          <button
            className="btn-icon"
            onClick={onSendC}
            disabled={!canSendInput || sendPending}
            title={tmuxUnavailableReason || "Send 'c' (check-in) to agent pane"}
          >c</button>
          {!agent.isLead && agent.status === 'active' && (
            <button
              className="btn-icon"
              onClick={onMakeLead}
              disabled={makeLeadPending}
              title="Assign as workspace lead"
            >★</button>
          )}
        </div>
        <form className="send-input-row" onSubmit={onSendCustom} onClick={e => e.stopPropagation()}>
          <input
            className="send-input-field"
            type="text"
            value={sendInput}
            onChange={e => setSendInput(e.target.value)}
            placeholder="send keys…"
            disabled={!canSendInput || sendPending}
          />
          <button
            className="btn-icon"
            type="submit"
            disabled={!canSendInput || sendPending || !sendInput.trim()}
            title={tmuxUnavailableReason || 'Send input to agent pane'}
          >↵</button>
        </form>
      </td>
    </tr>
  )
}
