import React, { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { useViewPreference } from '../shared/viewPreference.js'
import type { NamespaceAgentEntry } from '../types'
import { AgentRosterRow } from './AgentRosterRow'
import { ConversationView } from '../conversation/ConversationView'
import { SidePanel } from '../components'
import { useToast } from '../useToast'
import {
  buildTerminalAuditRequest,
  downloadTerminalAuditReport,
  postTerminalAudit,
  summarizeTerminalAudit,
  type TerminalAuditResponse
} from './terminalAudit'

const STALE_AFTER_MS = 35 * 60 * 1000
const DEAD_STATUSES = new Set(['transport_dead', 'expired', 'dead', 'stopped', 'exit', 'exited'])
const ROLE_ORDER = ['dev', 'reviewer', 'qa'] as const

export type AgentRosterFilter = 'active' | 'stale' | 'dead' | 'all'
export const AGENT_ROSTER_FILTERS: readonly AgentRosterFilter[] = ['active', 'stale', 'dead', 'all']
const AGENT_ROSTER_SORT_MODES: readonly AgentRosterSortMode[] = ['role', 'activity', 'status', 'name']
export type AgentRosterSortMode = 'role' | 'activity' | 'status' | 'name'

type AgentWorkspaceGroup = {
  workspaceId: string
  workspaceTitle: string
  agents: NamespaceAgentEntry[]
}

function getAgentStateRank(agent: NamespaceAgentEntry, now: number): number {
  const status = agent.status.toLowerCase()
  const ageMs = now - new Date(agent.lastHeartbeatAt || agent.updatedAt).getTime()
  const isStale = ageMs > STALE_AFTER_MS

  if (agent.isLive === true) return status === 'idle' ? 1 : 0
  if (DEAD_STATUSES.has(status)) return 3
  if (agent.isLive === false) return 2
  if (!isStale && status === 'active') return 0
  if (!isStale && status === 'idle') return 1
  return 2
}

function getAgentIdentityLabel(agent: NamespaceAgentEntry): string {
  return agent.operatorLabel?.trim() || agent.displayName?.trim() || agent.id
}

function getAgentTimestamp(agent: NamespaceAgentEntry): number {
  return new Date(agent.lastHeartbeatAt || agent.updatedAt).getTime()
}

function getAgentRoleRank(agent: NamespaceAgentEntry): number {
  const rank = ROLE_ORDER.findIndex((role) => agent.roles.includes(role))
  return rank === -1 ? ROLE_ORDER.length : rank
}

function compareRoleSort(left: NamespaceAgentEntry, right: NamespaceAgentEntry, now: number): number {
  const roleRank = getAgentRoleRank(left) - getAgentRoleRank(right)
  if (roleRank !== 0) return roleRank
  const stateRank = getAgentStateRank(left, now) - getAgentStateRank(right, now)
  if (stateRank !== 0) return stateRank
  const freshness = getAgentTimestamp(right) - getAgentTimestamp(left)
  if (freshness !== 0) return freshness
  return getAgentIdentityLabel(left).localeCompare(getAgentIdentityLabel(right))
}

function compareAgents(left: NamespaceAgentEntry, right: NamespaceAgentEntry, sortMode: AgentRosterSortMode, now: number): number {
  if (sortMode === 'role') return compareRoleSort(left, right, now)

  if (sortMode === 'activity') {
    const stateRank = getAgentStateRank(left, now) - getAgentStateRank(right, now)
    if (stateRank !== 0) return stateRank
    const freshness = getAgentTimestamp(right) - getAgentTimestamp(left)
    if (freshness !== 0) return freshness
    return compareRoleSort(left, right, now)
  }

  if (sortMode === 'status') {
    const statusOrder = left.status.localeCompare(right.status)
    if (statusOrder !== 0) return statusOrder
    const stateRank = getAgentStateRank(left, now) - getAgentStateRank(right, now)
    if (stateRank !== 0) return stateRank
    return getAgentIdentityLabel(left).localeCompare(getAgentIdentityLabel(right))
  }

  const nameOrder = getAgentIdentityLabel(left).localeCompare(getAgentIdentityLabel(right))
  if (nameOrder !== 0) return nameOrder
  return compareRoleSort(left, right, now)
}

function hasUsableTmuxBinding(agent: NamespaceAgentEntry): boolean {
  return Boolean(
    agent.terminalBinding &&
    agent.terminalBinding.status !== 'transport_dead' &&
    agent.terminalBinding.tmuxSessionName &&
    typeof agent.terminalBinding.tmuxPaneIndex === 'number'
  )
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

export function filterAndSortAgents(
  agents: NamespaceAgentEntry[],
  filter: AgentRosterFilter,
  sortMode: AgentRosterSortMode,
  now = Date.now()
): NamespaceAgentEntry[] {
  const list = agents.filter((agent) => {
    if (filter === 'all') return true
    const rank = getAgentStateRank(agent, now)
    if (filter === 'active') return rank !== 3
    if (filter === 'stale') return rank === 2
    if (filter === 'dead') return rank === 3
    return true
  })
  return [...list].sort((left, right) => compareAgents(left, right, sortMode, now))
}

export function buildGroupedAgentRoster(
  agents: NamespaceAgentEntry[],
  filter: AgentRosterFilter,
  sortMode: AgentRosterSortMode,
  now = Date.now()
): AgentWorkspaceGroup[] {
  const filtered = filterAndSortAgents(agents, filter, sortMode, now)
  const groups = new Map<string, AgentWorkspaceGroup>()

  for (const agent of filtered) {
    const current = groups.get(agent.workspaceId) || {
      workspaceId: agent.workspaceId,
      workspaceTitle: agent.workspaceTitle,
      agents: []
    }
    current.agents.push(agent)
    groups.set(agent.workspaceId, current)
  }

  return Array.from(groups.values())
    .sort((left, right) => {
      const leftFreshness = Math.max(...left.agents.map(getAgentTimestamp))
      const rightFreshness = Math.max(...right.agents.map(getAgentTimestamp))
      if (leftFreshness !== rightFreshness) return rightFreshness - leftFreshness
      return left.workspaceTitle.localeCompare(right.workspaceTitle)
    })
    .map((group) => ({
      ...group,
      agents: [...group.agents].sort((left, right) => {
        if (left.isLead !== right.isLead) return left.isLead ? -1 : 1
        return compareAgents(left, right, sortMode, now)
      })
    }))
}

const AGENT_ROSTER_FILTER_LABELS: Record<AgentRosterFilter, string> = {
  active: 'Live or not ended',
  stale: 'Not live / older',
  dead: 'Ended / transport lost',
  all: 'All'
}

/** How many agents each chip would show, so an operator can see what a filter holds before clicking it. */
export function countAgentsByFilter(
  agents: NamespaceAgentEntry[],
  now = Date.now()
): Record<AgentRosterFilter, number> {
  return {
    active: filterAndSortAgents(agents, 'active', 'role', now).length,
    stale: filterAndSortAgents(agents, 'stale', 'role', now).length,
    dead: filterAndSortAgents(agents, 'dead', 'role', now).length,
    all: agents.length
  }
}

export function AgentRosterControls({
  filter,
  sortMode,
  counts,
  onFilterChange,
  onSortChange,
  onReset
}: {
  filter: AgentRosterFilter
  sortMode: AgentRosterSortMode
  counts: Record<AgentRosterFilter, number>
  onFilterChange: (filter: AgentRosterFilter) => void
  onSortChange: (sortMode: AgentRosterSortMode) => void
  onReset?: () => void
}) {
  return (
    <div className="roster-toolbar">
      {/* Only `All` used to carry a count, so an operator could not tell an empty filter from an
          unclicked one, and aria-pressed was absent entirely (audit P1/P2). */}
      <div className="filter-chips" role="group" aria-label="Filter agents">
        {AGENT_ROSTER_FILTERS.map((value) => (
          <button
            key={value}
            className={`chip ${filter === value ? 'active' : ''}`}
            aria-pressed={filter === value}
            onClick={() => onFilterChange(value)}
          >
            {AGENT_ROSTER_FILTER_LABELS[value]} <span className="chip-count">({counts[value]})</span>
          </button>
        ))}
      </div>
      <label className="inline-control">
        <span>Sort</span>
        <select value={sortMode} onChange={(event) => onSortChange(event.target.value as AgentRosterSortMode)}>
          <option value="role">Role</option>
          <option value="activity">Activity</option>
          <option value="status">Status</option>
          <option value="name">Name</option>
        </select>
      </label>
      {onReset && <button type="button" className="secondary" onClick={onReset}>Reset view</button>}
    </div>
  )
}

export function AgentRoster({
  namespace,
  workspaceScope,
  agents,
  onSelect,
  selectedAgentId,
  selectedAgentWorkspaceId,
  onAgentUpdated,
  openConversationForAgentId
}: {
  namespace?: string
  workspaceScope?: string
  agents: NamespaceAgentEntry[]
  onSelect: (agent: NamespaceAgentEntry) => void
  selectedAgentId?: string
  selectedAgentWorkspaceId?: string
  onAgentUpdated?: (agent: NamespaceAgentEntry) => void
  /** Set from the `agents/conversation/<id>` route so another surface can open this agent's
   *  conversation directly. Until now the panel was reachable only by finding the row by hand. */
  openConversationForAgentId?: string
}) {
  const namespaceKey = namespace || 'work'
  const [conversationSelection, setConversationSelection] = useState<{
    agent: NamespaceAgentEntry
    namespace: string
    routeTarget?: string
  } | null>(null)
  // Gate the render itself: an effect-only cleanup would briefly mount the old transcript
  // after a scope/route change and could start a request before clearing its selection.
  const eligibleConversationAgents = useMemo(() => agents.filter(agent =>
    (!workspaceScope || agent.workspaceId === workspaceScope) &&
    (!agent.namespace || agent.namespace === namespaceKey)
  ), [agents, workspaceScope, namespaceKey])
  const conversationAgent = conversationSelection?.namespace === namespaceKey &&
    conversationSelection.routeTarget === openConversationForAgentId
    ? eligibleConversationAgents.find(agent => agent.id === conversationSelection.agent.id &&
      agent.workspaceId === conversationSelection.agent.workspaceId) || null
    : null
  useEffect(() => {
    if (!conversationSelection) return
    if (!conversationAgent) setConversationSelection(null)
    else if (conversationAgent !== conversationSelection.agent) {
      setConversationSelection({ ...conversationSelection, agent: conversationAgent })
    }
  }, [conversationAgent, conversationSelection])
  // A route can only open the panel once the named agent is actually in the loaded roster; an id
  // that matches nothing leaves the roster exactly as it was rather than opening an empty panel.
  useEffect(() => {
    if (!openConversationForAgentId) return
    const target = eligibleConversationAgents.find((agent) => agent.id === openConversationForAgentId)
    setConversationSelection(target ? { agent: target, namespace: namespaceKey, routeTarget: openConversationForAgentId } : null)
  }, [openConversationForAgentId, eligibleConversationAgents, namespaceKey])
  const preferencePage = !namespace || namespace === 'work' ? 'agents' : `agents:${namespace}`
  const [filter, setFilter, showFilter] = useViewPreference<AgentRosterFilter>(preferencePage, 'roster-filter', AGENT_ROSTER_FILTERS, 'active', workspaceScope)
  const [sortMode, setSortMode] = useViewPreference<AgentRosterSortMode>(preferencePage, 'roster-sort', AGENT_ROSTER_SORT_MODES, 'role', workspaceScope)
  const [workspaceSendPending, setWorkspaceSendPending] = useState<string | null>(null)
  const [workspaceExpirePending, setWorkspaceExpirePending] = useState<string | null>(null)
  const [workspaceAuditPending, setWorkspaceAuditPending] = useState<{ workspaceId: string; mode: 'preview' | 'create' } | null>(null)
  const [workspaceAuditLookback, setWorkspaceAuditLookback] = useState(15)
  const [workspaceAuditPreview, setWorkspaceAuditPreview] = useState<{ workspaceId: string; workspaceTitle: string; result: TerminalAuditResponse } | null>(null)
  const { addToast } = useToast()

  const filteredAgents = useMemo(() => {
    const now = Date.now()
    return filterAndSortAgents(agents, filter, sortMode, now)
  }, [agents, filter, sortMode])
  const filterCounts = useMemo(() => countAgentsByFilter(agents), [agents])
  const groupedAgents = useMemo(() => {
    const now = Date.now()
    return buildGroupedAgentRoster(agents, filter, sortMode, now)
  }, [agents, filter, sortMode])

  // Automatic widening changes this visit only; explicit operator choices stay stored.
  const wideningCheckedForScopeRef = useRef<string | null>(null)
  useEffect(() => {
    const scopeKey = `${preferencePage}/${workspaceScope || '@global'}`
    if (wideningCheckedForScopeRef.current === scopeKey || agents.length === 0) return
    wideningCheckedForScopeRef.current = scopeKey
    if (filter !== 'all' && filteredAgents.length === 0) showFilter('all')
  }, [agents, filter, filteredAgents, showFilter, preferencePage, workspaceScope])

  const sendWorkspaceC = async (workspaceId: string) => {
    if (workspaceSendPending) return
    const targets = filteredAgents.filter((agent) => agent.workspaceId === workspaceId && hasUsableTmuxBinding(agent))
    if (targets.length === 0) {
      addToast('No bound live/stale agents in this workspace.', 'error')
      return
    }

    setWorkspaceSendPending(workspaceId)
    const results = await Promise.all(targets.map(async (agent) => {
      const qs = new URLSearchParams({ workspaceId: agent.workspaceId }).toString()
      try {
        const res = await fetch(`/api/agents/${encodeURIComponent(agent.id)}/send-input?${qs}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ input: 'c', enter: true })
        })
        return { agent, ok: res.ok, error: res.ok ? undefined : await readSendInputError(res) }
      } catch (err) {
        return { agent, ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    }))
    setWorkspaceSendPending(null)

    const failed = results.filter((result) => !result.ok)
    if (failed.length > 0) addToast(`Sent c to ${results.length - failed.length}/${results.length}; ${failed.length} failed.`, 'error')
    else addToast(`Sent c to ${results.length} bound agent${results.length === 1 ? '' : 's'}.`, 'success')
  }

  const markWorkspaceStaleDead = async (workspaceId: string) => {
    if (workspaceExpirePending) return
    const now = Date.now()
    const targets = filteredAgents.filter((agent) => agent.workspaceId === workspaceId && getAgentStateRank(agent, now) === 2)
    if (targets.length === 0) {
      addToast('No stale agents shown in this workspace.', 'error')
      return
    }

    setWorkspaceExpirePending(workspaceId)
    const results = await Promise.all(targets.map(async (agent) => {
      try {
        const res = await fetch('/api/workspaces/agents/unregister', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ agentId: agent.id, reason: 'operator' })
        })
        return { agent, ok: res.ok, error: res.ok ? undefined : await res.text().catch(() => `HTTP ${res.status}`) }
      } catch (err) {
        return { agent, ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    }))
    setWorkspaceExpirePending(null)

    const failed = results.filter((result) => !result.ok)
    if (failed.length > 0) {
      addToast(`Marked ${results.length - failed.length}/${results.length} stale agents dead; ${failed.length} failed.`, 'error')
      return
    }
    addToast(`Marked ${results.length} stale agent${results.length === 1 ? '' : 's'} dead.`, 'success')
  }

  const runWorkspaceAudit = async (workspaceId: string, workspaceTitle: string, previewOnly: boolean) => {
    if (workspaceAuditPending) return
    const mode = previewOnly ? 'preview' : 'create'
    setWorkspaceAuditPending({ workspaceId, mode })
    try {
      const result = await postTerminalAudit(buildTerminalAuditRequest({
        workspaceId,
        lookbackMinutes: workspaceAuditLookback,
        previewOnly
      }))
      setWorkspaceAuditPreview({ workspaceId, workspaceTitle, result })
      if (previewOnly) {
        addToast(`Workspace audit preview ready: ${summarizeTerminalAudit(result.snapshot)}`, 'success')
      } else {
        addToast(result.task ? `Analysis task created: ${result.task.title}` : 'Analysis task created.', 'success')
      }
    } catch (err) {
      addToast(`Workspace audit failed: ${err instanceof Error ? err.message : String(err)}`, 'error')
    } finally {
      setWorkspaceAuditPending(null)
    }
  }

  if (agents.length === 0) {
    return (
      <div className="empty-state">
        <h3>No agents registered yet.</h3>
        <p className="muted">Launch an agent from your terminal or CLI to see it here.</p>
      </div>
    )
  }

  return (
    <div className="agent-roster">
      <AgentRosterControls
        filter={filter}
        sortMode={sortMode}
        counts={filterCounts}
        onFilterChange={setFilter}
        onSortChange={setSortMode}
        onReset={() => {
          setFilter('active')
          setSortMode('role')
          if (filterCounts.active === 0) showFilter('all')
        }}
      />
      <p className="muted">Filter counts use reported live state, registry status and, when live state is unknown, heartbeat age. Not live / older is included in Live or not ended. Row status also considers heartbeat age and terminal binding, so it can differ from the filter. These labels do not establish dispatch eligibility.</p>
      {filteredAgents.length === 0 && (
        <p className="muted roster-filtered-empty" role="status">
          No agents match the {AGENT_ROSTER_FILTER_LABELS[filter]} filter. {agents.length} agent{agents.length === 1 ? '' : 's'} in this scope. Choose All to show them.
        </p>
      )}
      <div className="roster-audit-toolbar">
        <label className="inline-control">
          <span>Audit minutes</span>
          <input
            type="number"
            min={1}
            max={120}
            value={workspaceAuditLookback}
            onChange={(event) => {
              setWorkspaceAuditLookback(Number(event.target.value))
              setWorkspaceAuditPreview(null)
            }}
          />
        </label>
        {workspaceAuditPreview && (
          <div className="terminal-audit-preview roster-terminal-audit-preview">
            <div className="terminal-audit-preview-head">
              <strong>{workspaceAuditPreview.workspaceTitle}</strong>
              <span className="muted">{summarizeTerminalAudit(workspaceAuditPreview.result.snapshot)}</span>
              <button
                type="button"
                className="btn-secondary"
                onClick={() => downloadTerminalAuditReport(`codorq-terminal-audit-${workspaceAuditPreview.workspaceId}.md`, workspaceAuditPreview.result.supportReportMarkdown)}
              >
                Download Report
              </button>
              <button
                type="button"
                disabled={workspaceAuditPending !== null}
                onClick={() => void runWorkspaceAudit(workspaceAuditPreview.workspaceId, workspaceAuditPreview.workspaceTitle, false)}
              >
                {workspaceAuditPending?.mode === 'create' ? 'Creating...' : 'Create Analysis Task'}
              </button>
            </div>
            <pre>{workspaceAuditPreview.result.supportReportMarkdown}</pre>
          </div>
        )}
      </div>

      <div className="roster-table-container">
        <table className="roster-table">
          <thead>
            <tr>
              <th>Agent Identity</th>
              <th>Family / Model</th>
              <th>Roles</th>
              <th>Workspace</th>
              <th>Current Task</th>
              <th>Heartbeat</th>
              <th>Terminal</th>
              <th>Context</th>
              <th>Queue</th>
              <th>Row status</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {groupedAgents.map((group) => {
              const targetCount = group.agents.filter(hasUsableTmuxBinding).length
              const now = Date.now()
              const staleCount = group.agents.filter((agent) => getAgentStateRank(agent, now) === 2).length
              return (
                <Fragment key={group.workspaceId}>
                  <tr className="workspace-agent-group-row">
                    <td colSpan={11}>
                      <div className="workspace-agent-group">
                        <span>{group.workspaceTitle}</span>
                        <span className="muted">{group.agents.length} shown · {targetCount} bound · {staleCount} not live / older (filter)</span>
                        <button
                          className="btn-secondary"
                          type="button"
                          disabled={targetCount === 0 || workspaceSendPending === group.workspaceId}
                          onClick={() => void sendWorkspaceC(group.workspaceId)}
                          title="Send c to all live/stale bound agents in this workspace"
                        >
                          {workspaceSendPending === group.workspaceId ? 'Sending c...' : 'Send c to WS'}
                        </button>
                        <button
                          className="btn-secondary"
                          type="button"
                          disabled={staleCount === 0 || workspaceExpirePending === group.workspaceId}
                          onClick={() => void markWorkspaceStaleDead(group.workspaceId)}
                          title="Mark all currently shown stale agents in this workspace as dead"
                        >
                          {workspaceExpirePending === group.workspaceId ? 'Marking...' : 'Mark stale dead'}
                        </button>
                        <button
                          className="btn-secondary"
                          type="button"
                          disabled={targetCount === 0 || workspaceAuditPending !== null}
                          onClick={() => void runWorkspaceAudit(group.workspaceId, group.workspaceTitle, true)}
                          title="Preview bounded redacted terminal excerpts for this workspace"
                        >
                          {workspaceAuditPending?.workspaceId === group.workspaceId && workspaceAuditPending.mode === 'preview'
                            ? 'Previewing...'
                            : 'Preview audit'}
                        </button>
                      </div>
                    </td>
                  </tr>
                  {group.agents.map((agent) => (
                    <AgentRosterRow
                      key={agent.id}
                      agent={agent}
                      onSelect={onSelect}
                      isSelected={agent.id === selectedAgentId &&
                        (selectedAgentWorkspaceId === undefined || agent.workspaceId === selectedAgentWorkspaceId)}
                      onAgentUpdated={onAgentUpdated}
                      onOpenConversation={agent => setConversationSelection({ agent, namespace: namespaceKey, routeTarget: openConversationForAgentId })}
                    />
                  ))}
                </Fragment>
              )
            })}
          </tbody>
        </table>
      </div>
      {conversationAgent && (
        <SidePanel
          open
          title={`Conversation with ${conversationAgent.displayName || conversationAgent.id}`}
          onClose={() => setConversationSelection(null)}
          manageFocus
        >
          <ConversationView
            namespace={namespace}
            workspaceId={conversationAgent.workspaceId}
            agentId={conversationAgent.id}
            agentDisplayName={getAgentIdentityLabel(conversationAgent)}
            title={`${conversationAgent.displayName || conversationAgent.id} ↔ operator`}
          />
        </SidePanel>
      )}
    </div>
  )
}
