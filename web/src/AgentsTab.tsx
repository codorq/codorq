import { useState, useEffect, useMemo } from 'react'
import type { NamespaceAgentEntry } from './types'
import { fetchJson } from './utils'
import { AgentRoster } from './agents/AgentRoster'
import { AgentInspectorPanel } from './agents/AgentInspectorPanel'
import { reconcileAgentList, reconcileSelectedAgent } from './agents/reconcileAgentUpdate'
import { useLiveEvents } from './lib/useLiveEvents'
import { readWorkspaceIdFromLocation, subscribeToWorkspaceScope } from './shared/workspaceScope'

interface OperatorAction {
  id: string
  approvalId: string
  workspaceId: string
  workspaceTitle?: string
  agentId: string
  agentDisplayName?: string
  kind: string
  description: string
  reason: string
  taskTitle?: string
  ageMs: number
  notification: {
    status: string
    pushAfter?: string
    channel: string
  }
}

export function AgentsTab({ namespace, route, workspaceId }: { namespace: string; route?: string; workspaceId?: string }) {
  // `agents/conversation/<agentId>` is how another surface asks for one agent's conversation
  // without duplicating the conversation panel or repeating the workspace label it already shows.
  const routedConversationAgentId = route?.startsWith('conversation/')
    ? route.slice('conversation/'.length).trim() || undefined
    : undefined
  const [agents, setAgents] = useState<NamespaceAgentEntry[]>([])
  const [operatorActions, setOperatorActions] = useState<OperatorAction[]>([])
  const [loading, setLoading] = useState(true)
  const [hasLoadedAgents, setHasLoadedAgents] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [inspectorSelection, setInspectorSelection] = useState<{
    agent: NamespaceAgentEntry
    namespace: string
  } | null>(null)
  const [subscribedScope, setWorkspaceScope] = useState(() => readWorkspaceIdFromLocation())
  const workspaceScope = workspaceId ?? subscribedScope

  useEffect(() => subscribeToWorkspaceScope(setWorkspaceScope), [])

  const scopedAgents = useMemo(
    () => workspaceScope ? agents.filter((agent) => agent.workspaceId === workspaceScope) : agents,
    [agents, workspaceScope]
  )
  // A scope change renders before passive cleanup. Resolve the inspector from the current
  // eligible roster now, including workspace identity when agent IDs overlap.
  const eligibleInspectorAgents = scopedAgents.filter((agent) => !agent.namespace || agent.namespace === namespace)
  const selectedAgent = inspectorSelection?.namespace === namespace ? inspectorSelection.agent : null
  const eligibleSelectedAgent = selectedAgent && (!workspaceScope || selectedAgent.workspaceId === workspaceScope)
    ? eligibleInspectorAgents.find((agent) => agent.id === selectedAgent.id && agent.workspaceId === selectedAgent.workspaceId) ||
      eligibleInspectorAgents.find((agent) => agent.workspaceId === selectedAgent.workspaceId &&
        agent.displayName === selectedAgent.displayName && agent.isLive) || null
    : null
  const visibleOperatorActions = useMemo(
    () => workspaceScope
      ? operatorActions.filter((action) => action.workspaceId === workspaceScope)
      : operatorActions,
    [operatorActions, workspaceScope]
  )

  const fetchAgents = async () => {
    try {
      const res = await fetchJson<{ ok: boolean; agents: NamespaceAgentEntry[] }>(
        `/api/workspaces/agents?namespace=${namespace}&includeExpired=true`
      )
      if (res.ok) {
        setAgents(res.agents)
        setHasLoadedAgents(true)
        setError(null)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to fetch agents')
    } finally {
      setLoading(false)
    }
  }

  const fetchOperatorActions = async () => {
    try {
      const res = await fetchJson<{ ok: boolean; actions: OperatorAction[] }>(
        `/api/operator-actions?namespace=${namespace}`
      )
      if (res.ok) {
        setOperatorActions(res.actions || [])
        setError(null)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to fetch operator actions')
    }
  }

  const resolveOperatorAction = async (approvalId: string, status: 'approved' | 'denied') => {
    try {
      await fetchJson('/api/operator-actions/resolve', {
        method: 'POST',
        body: { approvalId, status }
      })
      await Promise.all([fetchOperatorActions(), fetchAgents()])
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to resolve operator action')
    }
  }

  const { latestEvent } = useLiveEvents({
    types: [
      'agent.heartbeat',
      'agent.status_changed',
      'agent.registered',
      'task.transition',
      'workspace.updated',
      'session.started',
      'session.ended',
      'approval.created',
      'approval.resolved'
    ]
  })

  useEffect(() => {
    if (latestEvent) void Promise.all([fetchAgents(), fetchOperatorActions()])
  }, [latestEvent])

  useEffect(() => {
    void Promise.all([fetchAgents(), fetchOperatorActions()])
    const timer = setInterval(() => {
      void Promise.all([fetchAgents(), fetchOperatorActions()])
    }, 30000) // fallback poll reduced to 30s
    return () => clearInterval(timer)
  }, [namespace])

  useEffect(() => {
    if (!inspectorSelection) return
    if (!eligibleSelectedAgent) setInspectorSelection(null)
    else if (eligibleSelectedAgent !== inspectorSelection.agent) {
      setInspectorSelection({ agent: eligibleSelectedAgent, namespace })
    }
  }, [eligibleSelectedAgent, inspectorSelection, namespace])

  const handleAgentUpdated = (updated: NamespaceAgentEntry) => {
    setAgents((current) => current.map((agent) => agent.workspaceId === updated.workspaceId
      ? reconcileAgentList([agent], updated)[0] : agent))
    setInspectorSelection((current) => current?.namespace === namespace && current.agent.workspaceId === updated.workspaceId
      ? { ...current, agent: reconcileSelectedAgent(current.agent, updated)! } : current)
  }

  return (
    <div className="tab-agents">
      <header className="tab-header agents-header">
        <h2 style={{ margin: 0 }}>Agent roster</h2>
        <div className="header-actions">
          <button className="btn-secondary" onClick={fetchAgents}>Refresh</button>
        </div>
      </header>

      {error && <div className="error-banner" style={{ color: 'var(--danger)', marginBottom: 12 }}>{error}</div>}

      {visibleOperatorActions.length > 0 && (
        <section className="admin-section" style={{ marginBottom: 16 }}>
          <div className="section-header">
            <h3>Operator Attention</h3>
            <span className="badge">{visibleOperatorActions.length}</span>
          </div>
          <div style={{ display: 'grid', gap: 8 }}>
            {visibleOperatorActions.map((action) => (
              <div key={action.id} className="agent-card" style={{ display: 'grid', gap: 6 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'start' }}>
                  <div>
                    <strong>{action.taskTitle || action.description}</strong>
                    <div className="muted" style={{ fontSize: '0.8rem' }}>
                      {action.workspaceTitle || action.workspaceId} · {action.agentDisplayName || action.agentId} · {humanizeAge(action.ageMs)}
                    </div>
                  </div>
                  <span className="badge">{action.kind.replace(/_/g, ' ')}</span>
                </div>
                <div style={{ fontSize: '0.85rem' }}>{action.reason}</div>
                <div className="muted" style={{ fontSize: '0.75rem' }}>
                  Push: {action.notification.status} via {action.notification.channel}
                  {action.notification.pushAfter ? ` after ${new Date(action.notification.pushAfter).toLocaleTimeString()}` : ''}
                </div>
                <div className="button-row">
                  <button onClick={() => void resolveOperatorAction(action.approvalId, 'approved')}>Approve</button>
                  <button className="secondary danger" onClick={() => void resolveOperatorAction(action.approvalId, 'denied')}>Deny</button>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      <div className="tab-content">
        {loading ? (
          <p className="muted" role="status">Loading agents…</p>
        ) : !hasLoadedAgents ? (
          <p className="muted">Agent roster unavailable.</p>
        ) : <AgentRoster
          namespace={namespace}
          workspaceScope={workspaceScope || undefined}
          agents={scopedAgents}
          onSelect={(agent) => setInspectorSelection({ agent, namespace })}
          selectedAgentId={eligibleSelectedAgent?.id}
          selectedAgentWorkspaceId={eligibleSelectedAgent?.workspaceId}
          openConversationForAgentId={routedConversationAgentId}
          onAgentUpdated={handleAgentUpdated}
        />}
      </div>

      {eligibleSelectedAgent && (
        <div className="side-panel-backdrop">
          <AgentInspectorPanel
            key={`${namespace}:${eligibleSelectedAgent.workspaceId}:${eligibleSelectedAgent.id}`}
            agent={eligibleSelectedAgent}
            onClose={() => setInspectorSelection(null)}
            onAgentUpdated={handleAgentUpdated}
          />
        </div>
      )}
    </div>
  )
}

function humanizeAge(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m`
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}
