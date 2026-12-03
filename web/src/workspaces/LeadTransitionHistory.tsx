import * as React from 'react'
import type { LeadTransition } from '../types'
import { AgentName } from '../shared/agentNames'
import { formatTs } from '../utils'
import { BoundedListFooter, useBoundedList } from '../shared/boundedList'

export const LEAD_TRANSITION_PAGE_SIZE = 3

/** `loadLimit` is how many transitions the page requested; a full page means older ones exist. */
export function LeadTransitionHistory({ workspaceId, transitions, loadLimit, agentLabel }: { workspaceId: string; transitions: LeadTransition[]; loadLimit: number; agentLabel?: (id: string) => string | undefined }) {
  const list = useBoundedList(`lead-transitions:${workspaceId}`, transitions.length, LEAD_TRANSITION_PAGE_SIZE)
  return (
    <div ref={list.containerRef as React.RefObject<HTMLDivElement>} className="event-stream" style={{ marginTop: '10px' }}>
      {transitions.slice(0, list.visible).map((transition, index) => (
        <article className="event" key={transition.id} {...list.itemProps(index)}>
          <div className="event-head">
            <strong>{transition.trigger}</strong>
            <span className="muted">{formatTs(transition.createdAt)}</span>
          </div>
          <p className="muted">
            {transition.prevLeadAgentId ? <AgentName id={transition.prevLeadAgentId} displayName={agentLabel?.(transition.prevLeadAgentId)} /> : 'none'}{' → '}{transition.newLeadAgentId ? <AgentName id={transition.newLeadAgentId} displayName={agentLabel?.(transition.newLeadAgentId)} /> : 'none'}{' • actor '}{transition.actorAgentId ? <AgentName id={transition.actorAgentId} displayName={agentLabel?.(transition.actorAgentId)} /> : 'system'}
          </p>
          {transition.reason && <p className="muted">{transition.reason}</p>}
        </article>
      ))}
      {transitions.length === 0 && <p className="muted">No lead transition audit records yet.</p>}
      <BoundedListFooter
        list={list}
        noun="lead transitions"
        note={transitions.length >= loadLimit ? `latest ${loadLimit} loaded` : undefined}
      />
    </div>
  )
}
